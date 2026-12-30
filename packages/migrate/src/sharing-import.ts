import {
	canonicalValueJson,
	definePolicy,
	type PolicyRule,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import { canonicalDigest, DIGEST, policyDigestOf, compareText } from "./hash.js";
import { MAX_ASSIGNMENTS_PER_SUBJECT, MAX_PLANNED_ASSIGNMENTS, readImportId } from "./plan.js";

export interface SharingImportAssignment {
	readonly resourceId: string;
	readonly subject: ResourceRef;
	/** Complete effective rules, including inherited rules, for this subject on this resource. */
	readonly rules: readonly PolicyRule[];
	readonly expiresAt: string | null;
}

export interface SharingImportTarget {
	readonly tenantId: string;
	readonly resourceType: string;
	readonly policy: RolebookPolicy;
	readonly policyVersion: string;
	/** Required by adapters configured with a versioned policy-store fence. */
	readonly expectedPolicy?: { readonly generation: string; readonly tenantRolesRevision: string };
	readonly policyDigest: string;
	readonly configurationGeneration: string;
	readonly configurationDigest: string;
	readonly customRoleRevisions: Readonly<Record<string, string>>;
	readonly restoreEpoch: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
	readonly groupSubjectTypes: readonly string[];
	readonly inheritingTypes: readonly string[];
	readonly governedTypes: readonly string[];
	readonly incarnations: Readonly<Record<string, string>>;
	readonly priorMemberships: readonly SharingImportAssignment[];
	readonly unrelatedAssignments: readonly SharingImportAssignment[];
}

export interface SharingImportSource {
	readonly importId: string;
	readonly target: SharingImportTarget;
	readonly owners: readonly {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly owner: ResourceRef;
		readonly eligible: boolean;
	}[];
	readonly rows: readonly {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly subject: ResourceRef;
		readonly role: string;
		readonly expiresAt?: string | null;
	}[];
	readonly roleMap: Readonly<
		Record<string, { readonly label: string; readonly rules: readonly PolicyRule[] }>
	>;
	readonly missingExpiry?: "permanent";
	readonly acknowledgeGroupDenies?: boolean;
}

export interface SharingImportMember {
	readonly subject: ResourceRef;
	readonly label: string;
	readonly expiresAt: string | null;
	readonly denies: readonly string[];
}
export interface SharingImportResource {
	readonly resourceId: string;
	readonly owner: ResourceRef;
	readonly ownerDenies: readonly string[];
	readonly members: readonly SharingImportMember[];
}
export type Code =
	| "INVALID_INPUT"
	| "ASSIGNMENT_LIMIT"
	| "OWNER_REJECTED"
	| "ROLE_REDESIGN_REQUIRED"
	| "EXPIRY_REJECTED"
	| "USE_HIERARCHY_ADOPTION"
	| "GOVERNED_TYPE"
	| "CONFLICT";
class Refusal extends Error {
	constructor(readonly code: Code) {
		super(code);
	}
}
function requireValue(condition: unknown, code: Code = "INVALID_INPUT"): asserts condition {
	if (!condition) throw new Refusal(code);
}
export type Review<T> =
	| { readonly ok: true; readonly plan: T }
	| {
			readonly ok: false;
			readonly issues: readonly { readonly code: Code }[];
			readonly truncated: false;
	  };
function reviewed<T>(build: () => T): Review<T> {
	try {
		return { ok: true as const, plan: build() };
	} catch (error) {
		return {
			ok: false as const,
			issues: [{ code: error instanceof Refusal ? error.code : ("INVALID_INPUT" as const) }],
			truncated: false,
		};
	}
}

/** Snapshot before validation. Reject exotic objects before reflecting on them. */
function snapshot<T>(input: T): T {
	let budget = 4_000_000;
	function copy(value: unknown, depth: number): unknown {
		requireValue(--budget >= 0 && depth <= 64);
		if (
			value === null ||
			typeof value === "boolean" ||
			typeof value === "string" ||
			Number.isFinite(value)
		)
			return value;
		requireValue(typeof value === "object");
		const array = Array.isArray(value);
		const proto = Object.getPrototypeOf(value);
		const length = array ? Object.getOwnPropertyDescriptor(value, "length")?.value : 0;
		requireValue(
			array
				? proto === Array.prototype &&
						Number.isSafeInteger(length) &&
						length >= 0 &&
						length <= MAX_PLANNED_ASSIGNMENTS
				: proto === null || proto === Object.prototype,
		);
		const result = array ? [] : Object.create(null);
		const keys = Reflect.ownKeys(value);
		requireValue(!array || keys.length === length + 1);
		for (const key of keys) {
			if (array && key === "length") continue;
			requireValue(
				typeof key === "string" &&
					(!array || (/^(0|[1-9][0-9]*)$/.test(key) && Number(key) < length)),
			);
			const d = Object.getOwnPropertyDescriptor(value, key);
			requireValue(d?.enumerable && Object.hasOwn(d, "value"));
			Object.defineProperty(result, key, { value: copy(d.value, depth + 1), enumerable: true });
		}
		return Object.freeze(result);
	}
	return copy(input, 0) as T;
}
function id(value: unknown): asserts value is string {
	requireValue(
		typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("\0"),
	);
}
const UNSAFE = ["__proto__", "prototype", "constructor"];
function ref(subject: ResourceRef) {
	id(subject.type);
	id(subject.id);
	requireValue(
		/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(subject.type) && !UNSAFE.includes(subject.type),
	);
	requireValue(Object.keys(subject).length === 2);
	return canonicalValueJson(subject);
}
function expiry(value: string | null | undefined, permanent: boolean) {
	if (value == null) {
		requireValue(permanent, "EXPIRY_REJECTED");
		return null;
	}
	const match =
		typeof value === "string" &&
		/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/.exec(value);
	requireValue(match, "EXPIRY_REJECTED");
	const year = Number(match[1]),
		month = Number(match[2]),
		day = Number(match[3]);
	const days = [
		31,
		year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
		31,
		30,
		31,
		30,
		31,
		31,
		30,
		31,
		30,
		31,
	];
	requireValue(year > 0 && day > 0 && day <= (days[month - 1] ?? 0), "EXPIRY_REJECTED");
	return value;
}
function rulesOf(policy: RolebookPolicy, role: string, scope: string) {
	const pending = [role],
		seen = new Set<string>(),
		rules: PolicyRule[] = [];
	while (pending.length) {
		const name = pending.pop() as string;
		if (seen.has(name)) continue;
		seen.add(name);
		const definition = policy.roles[name];
		requireValue(Object.hasOwn(policy.roles, name) && definition?.scope === scope);
		rules.push(...definition.rules);
		pending.push(...(definition.inherits ?? []));
	}
	requireValue(rules.every((rule) => rule.permission.split(":")[0] === scope));
	return rules;
}
function ruleSet(rules: readonly PolicyRule[]) {
	return canonicalValueJson([...new Set(rules.map((rule) => canonicalValueJson(rule)))].sort());
}
function denies(rules: readonly PolicyRule[]) {
	return [
		...new Set(rules.filter((rule) => rule.effect === "deny").map((rule) => rule.permission)),
	].sort();
}
// Core's permission grammar: a type and an action, each a policy name, or `*` for every action.
// The names in `UNSAFE` are refused as well.
const PERMISSION = /^[A-Za-z][A-Za-z0-9._-]{0,127}:(?:[A-Za-z][A-Za-z0-9._-]{0,127}|\*)$/;
/** The resource type a permission is on. */
function scopeOf(permission: string) {
	return permission.split(":")[0] as string;
}
function validateAssignments(rows: readonly SharingImportAssignment[]) {
	requireValue(Array.isArray(rows));
	for (const row of rows) {
		id(row.resourceId);
		ref(row.subject);
		requireValue(Object.hasOwn(row, "expiresAt"));
		expiry(row.expiresAt, true);
		requireValue(
			Array.isArray(row.rules) &&
				row.rules.every(
					(rule: PolicyRule) =>
						(rule.effect === "allow" || rule.effect === "deny") &&
						typeof rule.permission === "string" &&
						PERMISSION.test(rule.permission) &&
						!rule.permission.split(":").some((part) => UNSAFE.includes(part)),
				),
		);
	}
}
/** A configured member role: its effective rules as canonical text, and what they deny. */
interface MemberRole {
	readonly label: string;
	readonly rules: string;
	readonly denies: readonly string[];
}
export interface SharingImportPlan {
	readonly manifest: {
		readonly version: 1;
		readonly tenantId: string;
		readonly resourceType: string;
		readonly importId: string;
		readonly restoreEpoch: string;
		readonly sourceDigest: string;
		readonly targetDigest: string;
		readonly configurationDigest: string;
		readonly assignmentsDigest: string;
		readonly ownershipRole: string;
		readonly acknowledgeGroupDenies: boolean;
		readonly groupSubjectTypes: readonly string[];
		readonly chunks: readonly string[];
	};
	readonly planDigest: string;
	readonly chunks: readonly {
		readonly chunkDigest: string;
		readonly body: SharingImportResource;
	}[];
}
export function planSharingImport(raw: SharingImportSource): Review<SharingImportPlan> {
	return reviewed(() => {
		const source = snapshot(raw),
			t = source.target;
		readImportId(source.importId);
		id(t.tenantId);
		id(t.resourceType);
		id(t.restoreEpoch);
		id(t.configurationGeneration);
		id(t.policyVersion);
		if (t.expectedPolicy !== undefined) {
			id(t.expectedPolicy.generation);
			id(t.expectedPolicy.tenantRolesRevision);
		}
		requireValue(
			typeof t.configurationDigest === "string" &&
				DIGEST.test(t.configurationDigest) &&
				policyDigestOf(t.policy) === t.policyDigest &&
				t.policy.version === t.policyVersion,
		);
		for (const list of [t.groupSubjectTypes, t.inheritingTypes, t.governedTypes]) {
			requireValue(Array.isArray(list));
			for (const name of list) id(name);
			requireValue(new Set(list).size === list.length);
		}
		requireValue(!t.inheritingTypes.includes(t.resourceType), "USE_HIERARCHY_ADOPTION");
		requireValue(!t.governedTypes.includes(t.resourceType), "GOVERNED_TYPE");
		for (const record of [t.customRoleRevisions, t.incarnations, t.memberRoles]) {
			requireValue(record && typeof record === "object" && !Array.isArray(record));
			for (const v of Object.values(record)) id(v);
		}
		const policy = definePolicy(t.policy as never) as RolebookPolicy;
		const ownerDenies = denies(rulesOf(policy, t.ownershipRole, t.resourceType));
		const groupTypes = new Set(t.groupSubjectTypes);
		const configured = new Map<string, MemberRole>();
		for (const [label, role] of Object.entries(t.memberRoles)) {
			requireValue(/^[a-z][a-z0-9_]{0,127}$/.test(label) && role !== t.ownershipRole);
			const rules = rulesOf(policy, role, t.resourceType);
			configured.set(label, { label, rules: ruleSet(rules), denies: denies(rules) });
		}
		requireValue(
			configured.size > 0 &&
				source.roleMap !== null &&
				typeof source.roleMap === "object" &&
				!Array.isArray(source.roleMap),
		);
		const mapped = new Map<string, MemberRole>();
		for (const [role, mapping] of Object.entries(source.roleMap)) {
			const member = configured.get(mapping.label);
			requireValue(member && ruleSet(mapping.rules) === member.rules, "ROLE_REDESIGN_REQUIRED");
			mapped.set(role, member);
		}
		validateAssignments(t.priorMemberships);
		validateAssignments(t.unrelatedAssignments);
		requireValue(Array.isArray(source.rows) && Array.isArray(source.owners));
		requireValue(
			source.rows.length +
				source.owners.length +
				t.priorMemberships.length +
				t.unrelatedAssignments.length <=
				MAX_PLANNED_ASSIGNMENTS,
			"ASSIGNMENT_LIMIT",
		);
		// Sharing binds an individual's assignments together with all matching group rows. Without
		// a directory projection every group could overlap the busiest individual on this resource.
		const counts = new Map<
			string,
			{ direct: Map<string, number>; maxDirect: number; groups: number }
		>();
		function countAssignment(resourceId: string, subject: ResourceRef, key = ref(subject)) {
			const count = counts.get(resourceId) ?? {
				direct: new Map<string, number>(),
				maxDirect: 0,
				groups: 0,
			};
			if (groupTypes.has(subject.type)) count.groups++;
			else {
				const n = (count.direct.get(key) ?? 0) + 1;
				count.direct.set(key, n);
				count.maxDirect = Math.max(count.maxDirect, n);
			}
			requireValue(
				count.groups + count.maxDirect <= MAX_ASSIGNMENTS_PER_SUBJECT,
				"ASSIGNMENT_LIMIT",
			);
			counts.set(resourceId, count);
		}
		for (const row of t.unrelatedAssignments) countAssignment(row.resourceId, row.subject);
		for (const row of t.priorMemberships) countAssignment(row.resourceId, row.subject);
		const prior = new Set(t.priorMemberships.map((row) => row.resourceId));
		const resources = new Map<
			string,
			{ owner: ResourceRef; members: Map<string, SharingImportMember> }
		>();
		for (const row of source.owners) {
			requireValue(
				Object.keys(row).every((key) =>
					["tenantId", "resourceId", "owner", "eligible"].includes(key),
				),
			);
			id(row.resourceId);
			countAssignment(row.resourceId, row.owner);
			requireValue(
				row.tenantId === t.tenantId &&
					row.eligible === true &&
					!groupTypes.has(row.owner.type) &&
					!resources.has(row.resourceId),
				"OWNER_REJECTED",
			);
			requireValue(
				!Object.hasOwn(t.incarnations, row.resourceId) && !prior.has(row.resourceId),
				"CONFLICT",
			);
			resources.set(row.resourceId, { owner: row.owner, members: new Map() });
		}
		for (const row of source.rows) {
			requireValue(
				Object.keys(row).every((key) =>
					["tenantId", "resourceId", "subject", "role", "expiresAt"].includes(key),
				),
			);
			const resource = resources.get(row.resourceId),
				key = ref(row.subject);
			requireValue(
				row.tenantId === t.tenantId && resource && ref(resource.owner) !== key,
				"OWNER_REJECTED",
			);
			const mapping = mapped.get(row.role);
			requireValue(
				mapping &&
					(!mapping.denies.length ||
						!groupTypes.has(row.subject.type) ||
						source.acknowledgeGroupDenies === true),
				"ROLE_REDESIGN_REQUIRED",
			);
			const expiresAt = expiry(row.expiresAt, source.missingExpiry === "permanent"),
				old = resource.members.get(key);
			requireValue(
				!old || (old.expiresAt === expiresAt && configured.get(old.label)?.rules === mapping.rules),
				"ROLE_REDESIGN_REQUIRED",
			);
			if (!old) countAssignment(row.resourceId, row.subject, key);
			if (!old || mapping.label < old.label)
				resource.members.set(key, {
					subject: row.subject,
					label: mapping.label,
					denies: mapping.denies,
					expiresAt,
				});
		}
		const chunks = [...resources]
			.sort(([left], [right]) => compareText(left, right))
			.map(([resourceId, resource]) => {
				const body: SharingImportResource = {
					resourceId,
					owner: resource.owner,
					ownerDenies,
					members: [...resource.members]
						.sort(([left], [right]) => compareText(left, right))
						.map(([, member]) => member),
				};
				return { body, chunkDigest: canonicalDigest(body) };
			});
		const {
			incarnations: _incarnations,
			priorMemberships: _prior,
			unrelatedAssignments,
			...configuration
		} = t;
		const orderedAssignments = unrelatedAssignments.map(canonicalValueJson).sort();
		const manifest = {
			ownershipRole: t.ownershipRole,
			acknowledgeGroupDenies: source.acknowledgeGroupDenies === true,
			groupSubjectTypes: t.groupSubjectTypes,
			configurationDigest: canonicalDigest(configuration),
			assignmentsDigest: canonicalDigest(orderedAssignments),
			version: 1 as const,
			importId: source.importId,
			tenantId: t.tenantId,
			resourceType: t.resourceType,
			restoreEpoch: t.restoreEpoch,
			targetDigest: canonicalDigest({ ...t, unrelatedAssignments: orderedAssignments }),
			sourceDigest: canonicalDigest({
				...source,
				target: null,
				rows: source.rows.map(canonicalValueJson).sort(),
				owners: source.owners.map(canonicalValueJson).sort(),
			}),
			chunks: chunks.map((chunk) => chunk.chunkDigest),
		};
		return snapshot({ manifest, planDigest: canonicalDigest(manifest), chunks });
	});
}

export interface SharingImportCommit {
	readonly planDigest: string;
	readonly chunkDigest: string;
	readonly incarnation: string;
	readonly revision: string;
	readonly appliedAt: string;
}
export interface SharingRollbackReview {
	readonly plan: SharingImportPlan;
	readonly chunkIndex: number;
	readonly commit: SharingImportCommit;
	readonly incarnation: string | null;
	readonly revision: string;
	readonly restoreEpoch: string;
	readonly unrelatedAssignments: readonly SharingImportAssignment[];
	readonly reviewedAt: string;
}
/** Preview one committed resource. A revision mismatch refuses the entire resource. */
export interface SharingImportRollbackPlan {
	readonly body: {
		readonly commit: SharingImportCommit;
		readonly resourceId: string;
		readonly owner: ResourceRef;
		readonly members: readonly SharingImportMember[];
		readonly reviewedAt: string;
		readonly restoreEpoch: string;
		readonly assignmentsDigest: string;
		readonly denyLifting: readonly string[];
	};
	readonly rollbackDigest: string;
}
export function planSharingImportRollback(
	raw: SharingRollbackReview,
): Review<SharingImportRollbackPlan> {
	return reviewed(() => {
		const {
			plan,
			chunkIndex,
			commit,
			incarnation,
			revision,
			restoreEpoch,
			unrelatedAssignments,
			reviewedAt,
		} = snapshot(raw);
		const chunk = plan.chunks[chunkIndex];
		requireValue(
			chunk &&
				canonicalDigest(plan.manifest) === plan.planDigest &&
				plan.planDigest === commit.planDigest &&
				plan.manifest.chunks[chunkIndex] === commit.chunkDigest &&
				chunk.chunkDigest === canonicalDigest(chunk.body) &&
				chunk.chunkDigest === commit.chunkDigest &&
				plan.manifest.restoreEpoch === restoreEpoch &&
				incarnation === commit.incarnation &&
				revision === "1" &&
				revision === commit.revision,
			"CONFLICT",
		);
		id(incarnation);
		requireValue(typeof reviewedAt === "string" && typeof commit.appliedAt === "string");
		expiry(reviewedAt, false);
		expiry(commit.appliedAt, false);
		requireValue(reviewedAt >= commit.appliedAt);
		validateAssignments(unrelatedAssignments);
		requireValue(Array.isArray(plan.manifest.groupSubjectTypes));
		const groupTypes = new Set(plan.manifest.groupSubjectTypes);
		// Allowed permissions, and beside each set the resource types they are on. Only a wildcard
		// deny consults the scopes: any allow on its resource type overlaps it.
		const all = new Set<string>(),
			allScopes = new Set<string>(),
			groups = new Set<string>(),
			groupScopes = new Set<string>(),
			direct = new Map<string, Set<string>>(),
			directScopes = new Map<string, Set<string>>();
		for (const row of unrelatedAssignments) {
			if (
				row.resourceId !== chunk.body.resourceId ||
				(row.expiresAt !== null && row.expiresAt <= reviewedAt)
			)
				continue;
			const key = ref(row.subject),
				isGroup = groupTypes.has(row.subject.type),
				permissions = direct.get(key) ?? new Set<string>(),
				scopes = directScopes.get(key) ?? new Set<string>();
			direct.set(key, permissions);
			directScopes.set(key, scopes);
			for (const { effect, permission } of row.rules)
				if (effect === "allow") {
					const scope = scopeOf(permission);
					all.add(permission);
					allScopes.add(scope);
					permissions.add(permission);
					scopes.add(scope);
					if (isGroup) {
						groups.add(permission);
						groupScopes.add(scope);
					}
				}
		}
		// Group populations and conditional or field-restricted rules may overlap.
		const risk = new Set<string>();
		function review(subject: ResourceRef, denied: readonly string[]) {
			const key = groupTypes.has(subject.type) ? undefined : ref(subject);
			const applicable =
				key === undefined
					? [{ permissions: all, scopes: allScopes }]
					: [
							{ permissions: groups, scopes: groupScopes },
							{ permissions: direct.get(key), scopes: directScopes.get(key) },
						];
			for (const p of denied) {
				const scope = scopeOf(p);
				if (
					applicable.some(
						({ permissions, scopes }) =>
							permissions?.has(p) ||
							permissions?.has(`${scope}:*`) ||
							(p.endsWith(":*") && scopes?.has(scope)),
					)
				)
					risk.add(p);
			}
		}
		review(chunk.body.owner, chunk.body.ownerDenies);
		for (const m of chunk.body.members)
			if (m.expiresAt === null || m.expiresAt > reviewedAt) review(m.subject, m.denies);
		const denyLifting = [...risk].sort();
		const body = {
			commit,
			resourceId: chunk.body.resourceId,
			owner: chunk.body.owner,
			members: chunk.body.members.filter(
				(m) => m.expiresAt === null || m.expiresAt > commit.appliedAt,
			),
			restoreEpoch,
			reviewedAt,
			assignmentsDigest: canonicalDigest(unrelatedAssignments.map(canonicalValueJson).sort()),
			denyLifting,
		};
		return snapshot({ body, rollbackDigest: canonicalDigest(body) });
	});
}
