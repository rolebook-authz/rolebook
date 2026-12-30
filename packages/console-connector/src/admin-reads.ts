/**
 * The console's preview and inspection commands. Each one runs as the console principal, after the
 * host's `authorizeAdministration` admits it for that tenant, and only reads: a preview writes
 * nothing, including `policy.preview`, whose candidate document is compared in memory.
 */
import type {
	ChangePreview,
	CommandParams,
	CommandResult,
	ImpactReport,
	ImpactReportV2,
	Item,
	Person,
	Reason,
} from "@rolebook/console-protocol";

import type { ResourceRef, RolebookPolicy } from "@rolebook/core";
import type { ListGrantsRequest, SubjectAccessReason } from "@rolebook/sharing";
import { bounded, retryableBeforeEffect } from "./bound.js";
import type { ResolvedOptions } from "./options.js";
import { completeRoleSet, roleKey } from "./role-set.js";

/** The refusal a read command answers with; `commands.ts` maps it to a `CommandFailure`. */
export class ReadRefusal extends Error {
	constructor(
		readonly code:
			| "NOT_FOUND"
			| "INVALID_PARAMS"
			| "POLICY_INVALID"
			| "UNSUPPORTED_COMMAND"
			| "BUSY"
			| "INTERNAL",
		readonly details?: { readonly code: string },
	) {
		super(code);
	}
}

const MAX_EXAMPLES = 50;

const iso = (value: unknown): string | undefined =>
	value instanceof Date ? value.toISOString() : typeof value === "string" ? value : undefined;

function itemOf(resource: ResourceRef): Item {
	return { resource: { type: resource.type, id: resource.id }, name: resource.id, path: [] };
}

function personOf(subject: ResourceRef): Person {
	return {
		subject: { type: subject.type, id: subject.id },
		kind: subject.type === "team" ? "team" : "person",
		name: subject.id,
	};
}

function tenantOf(options: ResolvedOptions, tenantId: string) {
	return options.sharing.forTenant({ tenantId, actor: options.consolePrincipal });
}

function call<T>(options: ResolvedOptions, work: () => Promise<T> | T): Promise<T> {
	return bounded(work, options.commandTimeoutMs);
}

export async function describeAccessCommand(
	options: ResolvedOptions,
	params: CommandParams<"access.describe">,
	detailed = false,
): Promise<CommandResult<"access.describe" | "access.describe.v2">> {
	const result = await call(options, () =>
		tenantOf(options, params.tenantId).describeAccess({ resource: params.resource }),
	);
	if (!result.ok) throw new ReadRefusal("NOT_FOUND");
	const access = result.access;
	if (!detailed && access.inherited?.length) throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const status = (row: { readonly roleUnavailable?: true }) => {
		if (row.roleUnavailable === undefined) return {};
		if (!detailed) throw new ReadRefusal("UNSUPPORTED_COMMAND");
		return { roleUnavailable: row.roleUnavailable };
	};
	const view = {
		access: {
			resource: { type: access.resource.type, id: access.resource.id },
			sharingRevision: access.sharingRevision,
			owner: {
				subject: access.owner.subject,
				createdAt: iso(access.owner.createdAt) as string,
				createdBy: access.owner.createdBy,
			},
			members: access.members.map((member) => ({
				subject: member.subject,
				role: member.role,
				...status(member),
				createdAt: iso(member.createdAt) as string,
				createdBy: member.createdBy,
				...(member.expiresAt === undefined ? {} : { expiresAt: iso(member.expiresAt) as string }),
			})),
			...(access.invitations === undefined
				? {}
				: {
						invitations: access.invitations.map((invitation) => ({
							id: invitation.id,
							recipient: invitation.recipient as never,
							role: invitation.role,
							...status(invitation),
							expiresAt: iso(invitation.expiresAt) as string,
							...(invitation.membershipExpiresAt === undefined
								? {}
								: { membershipExpiresAt: iso(invitation.membershipExpiresAt) as string }),
							createdAt: iso(invitation.createdAt) as string,
							createdBy: invitation.createdBy,
						})),
					}),
		},
		item: itemOf(params.resource),
		people: {},
	};
	if (!detailed) return view;
	return {
		...view,
		version: 2,
		access: {
			...view.access,
			inherited: (access.inherited ?? []).map((member) => ({
				from: member.from,
				depth: member.depth,
				subject: member.subject,
				role: member.role,
				...status(member),
				...(member.expiresAt === undefined ? {} : { expiresAt: iso(member.expiresAt) as string }),
			})),
		},
	};
}

function directReason(reason: SubjectAccessReason): Reason {
	if (reason.kind === "owner") return { kind: "owner" };
	if (reason.kind === "member")
		return {
			kind: "member",
			role: reason.role,
			...(reason.expiresAt === undefined ? {} : { expiresAt: reason.expiresAt.toISOString() }),
		};
	throw new ReadRefusal("UNSUPPORTED_COMMAND");
}

export async function accessForPersonCommand(
	options: ResolvedOptions,
	params: CommandParams<"access.forPerson">,
	detailed = false,
): Promise<CommandResult<"access.forPerson" | "access.forPerson.v2">> {
	const tenant = tenantOf(options, params.tenantId);
	if (typeof tenant.listSubjectAccess !== "function") throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const page = await call(options, () =>
		(tenant.listSubjectAccess as NonNullable<typeof tenant.listSubjectAccess>)({
			subject: params.subject,
			type: params.type,
			limit: params.limit,
			...(params.cursor === undefined ? {} : { cursor: params.cursor }),
		}),
	);
	const result = {
		person: personOf(params.subject),
		// The subject's tenant eligibility as Sharing read it in the listing's own snapshot; absent
		// (an ineligible console principal) is never reported as eligible.
		eligible: page.subjectEligible === true,
		people: {},
		nextCursor: page.nextCursor ?? null,
	};
	const items = <R>(encode: (reason: SubjectAccessReason) => R) =>
		page.items.map((entry) => ({
			item: itemOf(entry.resource),
			allowed: { ...entry.allowed },
			reasons: entry.reasons.map(encode),
		}));
	if (!detailed) return { ...result, items: items(directReason) };
	return {
		...result,
		version: 2,
		items: items((reason) =>
			reason.kind === "other" ? { kind: "other" as const } : directReason(reason),
		),
	};
}

export async function previewChangeCommand(
	options: ResolvedOptions,
	params: CommandParams<"access.previewChange">,
	command: unknown,
): Promise<ChangePreview> {
	const tenant = tenantOf(options, params.tenantId);
	if (typeof tenant.previewCommand !== "function") throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const preview = await call(options, () =>
		(tenant.previewCommand as NonNullable<typeof tenant.previewCommand>)(command as never),
	);
	if (!preview.ok) {
		if (preview.code === "NOT_FOUND_OR_DENIED") throw new ReadRefusal("NOT_FOUND");
		// The library preview could not establish its stored-state evidence; the connector has no
		// truer answer than that this preview is unsupported here.
		if (preview.code === "PREVIEW_UNAVAILABLE") throw new ReadRefusal("UNSUPPORTED_COMMAND");
		throw new ReadRefusal("INVALID_PARAMS", { code: preview.code });
	}
	const warnings: ChangePreview["warnings"] = [];
	for (const warning of preview.warnings) {
		if (warning === "KEEPS_ACCESS_THROUGH_TEAM")
			warnings.push({ code: warning, message: "Access remains through another grant" });
		if (warning === "LOSES_OWNERSHIP")
			warnings.push({ code: warning, message: "The current owner keeps no role" });
	}
	return {
		person: preview.subject ? personOf(preview.subject) : null,
		before: { role: preview.before.role, allowed: { ...preview.before.allowed } },
		after: { role: preview.after.role, allowed: { ...preview.after.allowed } },
		otherAccess: [],
		warnings,
		people: {},
	};
}

export async function governanceListCommand(
	options: ResolvedOptions,
	params: CommandParams<"governance.listRequests">,
): Promise<CommandResult<"governance.listRequests">> {
	const governance = tenantOf(options, params.tenantId).governance;
	if (!governance) throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const page = await call(options, () =>
		governance.listRequests({
			limit: params.limit,
			...(params.cursor === undefined ? {} : { cursor: params.cursor }),
			...(params.status === undefined ? {} : { status: params.status as never }),
			...(params.resource === undefined ? {} : { resource: params.resource }),
		}),
	);
	if (page.status !== "OK") return { status: "UNAVAILABLE" };
	return {
		status: "OK",
		items: page.items.map((item) => ({
			requestId: item.requestId,
			commandKind: item.commandKind,
			resource: { type: item.resource.type, id: item.resource.id },
			status: item.status as never,
			createdAt: item.createdAt,
			expiresAt: item.expiresAt,
			requester: { type: item.requester.type, id: item.requester.id },
			approvalCount: item.approvalCount,
			threshold: item.threshold,
		})),
		nextCursor: page.nextCursor,
		exhausted: page.exhausted,
	};
}

export async function delegationGrantsCommand(
	options: ResolvedOptions,
	params: CommandParams<"delegation.listGrants">,
): Promise<CommandResult<"delegation.listGrants">> {
	const listGrants = options.delegatedGrants;
	if (!listGrants) throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const { tenantId, ...rest } = params;
	// Absent filters stay absent: the service's own defaults apply, never a widened listing.
	const request = Object.fromEntries(
		Object.entries(rest).filter(([, value]) => value !== undefined),
	) as unknown as ListGrantsRequest;
	const result = await call(options, () =>
		listGrants({ tenantId, actor: options.consolePrincipal, request }),
	);
	if (!result.ok) throw new ReadRefusal("INVALID_PARAMS", { code: result.code });
	// Every grant must be the console principal's in the asked relationship: issuer, represented
	// subject, or (no role asked) either. One that is not refuses the whole page.
	const principal = options.consolePrincipal;
	const mine = (ref: ResourceRef) => ref.type === principal.type && ref.id === principal.id;
	const inRole = (grant: {
		readonly issuer: ResourceRef;
		readonly representedSubject: ResourceRef;
	}) =>
		params.role === "issuer"
			? mine(grant.issuer)
			: params.role === "representedSubject"
				? mine(grant.representedSubject)
				: mine(grant.issuer) || mine(grant.representedSubject);
	if (!result.grants.every(inRole)) throw new ReadRefusal("INTERNAL");
	return {
		grants: result.grants.map((grant) => ({
			id: grant.id,
			representedSubject: grant.representedSubject,
			issuer: grant.issuer,
			delegate: grant.delegate,
			revision: grant.revision,
			expiresAt: grant.expiresAt,
			status: grant.status,
		})),
		nextCursor: result.nextCursor ?? null,
	};
}

export async function tenantRolesUsageCommand(
	options: ResolvedOptions,
	params: CommandParams<"tenantRoles.usage">,
): Promise<CommandResult<"tenantRoles.usage">> {
	const customRoles = options.sharing.customRoles;
	const usage = customRoles?.usage;
	if (typeof usage !== "function") throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const result = await call(options, () =>
		usage.call(customRoles, { tenantId: params.tenantId, roles: params.roles }),
	);
	if (!result.ok) throw new ReadRefusal("INVALID_PARAMS", { code: result.code });
	return { usage: result.usage.map((entry) => ({ ...entry })) };
}

/** One custom role's permission changes in one tenant. */
interface RoleChange {
	readonly tenantId: string;
	readonly resourceType: string;
	readonly label: string;
	readonly gained: readonly string[];
	readonly lost: readonly string[];
}

/**
 * Live memberships of each changed role in its tenant, from `customRoles.usage`. A membership is one
 * holder on one resource, so these counts bound the people affected from above.
 */
async function roleMemberships(
	options: ResolvedOptions,
	tenantId: string,
	roles: readonly RoleChange[],
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const customRoles = options.sharing.customRoles;
	const usage = customRoles?.usage;
	if (roles.length === 0) return counts;
	if (typeof usage !== "function") throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const result = await call(options, () =>
		usage.call(customRoles, {
			tenantId,
			roles: roles.map((role) => ({ resourceType: role.resourceType, label: role.label })),
		}),
	);
	if (!result.ok) throw new ReadRefusal("INVALID_PARAMS", { code: result.code });
	const missing = new Set(roles.map((role) => `${role.resourceType}\u0000${role.label}`));
	if (result.tenantId !== tenantId) throw new ReadRefusal("INTERNAL");
	for (const entry of result.usage) {
		const key = `${entry.resourceType}\u0000${entry.label}`;
		if (!missing.delete(key) || !Number.isSafeInteger(entry.memberships) || entry.memberships < 0)
			throw new ReadRefusal("INTERNAL");
		counts.set(key, entry.memberships);
	}
	if (missing.size) throw new ReadRefusal("INTERNAL");
	return counts;
}

function countedMemberships(
	counts: ReadonlyMap<string, number> | undefined,
	role: RoleChange,
): number {
	const count = counts?.get(`${role.resourceType}\u0000${role.label}`);
	if (count === undefined) throw new ReadRefusal("INTERNAL");
	return count;
}

/** Accumulates permission changes, people and items into one `ImpactReport`. */
class ImpactTally {
	private readonly gaining: Set<string>;
	private readonly losing: Set<string>;
	private gainingMemberships: number;
	private losingMemberships: number;
	private sampledPairs: number;
	private roleMemberships: number;
	private truncated: boolean;
	private readonly byChange: Map<
		string,
		{
			direction: "gain" | "lose";
			permission: string;
			people: Set<string>;
			memberships: number;
			items: Set<string>;
			examplePairs: Set<string>;
			examples: ImpactReport["changes"][number]["examples"][number][];
		}
	>;

	constructor() {
		this.gaining = new Set();
		this.losing = new Set();
		this.gainingMemberships = 0;
		this.losingMemberships = 0;
		this.sampledPairs = 0;
		this.roleMemberships = 0;
		this.truncated = false;
		this.byChange = new Map();
	}

	private entry(direction: "gain" | "lose", permission: string) {
		const key = `${direction}\u0000${permission}`;
		const found = this.byChange.get(key);
		if (found) return found;
		const created = {
			direction,
			permission,
			people: new Set<string>(),
			memberships: 0,
			items: new Set<string>(),
			examplePairs: new Set<string>(),
			examples: [],
		};
		this.byChange.set(key, created);
		return created;
	}

	/** One sampled (person, item) pair whose decision changes. */
	pair(
		tenantId: string,
		direction: "gain" | "lose",
		permission: string,
		person: ResourceRef,
		resource: ResourceRef,
	): void {
		const who = JSON.stringify([tenantId, person.type, person.id]);
		(direction === "gain" ? this.gaining : this.losing).add(who);
		const entry = this.entry(direction, permission);
		entry.people.add(who);
		entry.items.add(JSON.stringify([tenantId, resource.type, resource.id]));
		if (entry.examples.length >= MAX_EXAMPLES) return;
		const pair = JSON.stringify([tenantId, person.type, person.id, resource.type, resource.id]);
		if (entry.examplePairs.has(pair)) return;
		entry.examplePairs.add(pair);
		entry.examples.push({ tenantId, person, item: itemOf(resource) });
	}

	scannedPairs(pairs: number, exhaustive: boolean): void {
		this.sampledPairs += pairs;
		this.truncated ||= !exhaustive;
	}

	markTruncated(): void {
		this.truncated = true;
	}

	/** A custom role whose holders gain or lose permissions: counted by its live memberships. */
	role(change: RoleChange, memberships: number): void {
		this.roleMemberships += memberships;
		if (change.gained.length > 0) this.gainingMemberships += memberships;
		if (change.lost.length > 0) this.losingMemberships += memberships;
		for (const permission of change.gained)
			this.entry("gain", permission).memberships += memberships;
		for (const permission of change.lost) this.entry("lose", permission).memberships += memberships;
	}

	report(detailed: boolean): ImpactReport | ImpactReportV2 {
		// Usage has no identities. One person can hold several memberships and also be sampled.
		const totals = {
			peopleGaining: this.gaining.size,
			peopleLosing: this.losing.size,
			people: [],
		};
		const changes = [...this.byChange.values()].map((entry) => ({
			direction: entry.direction,
			permission: entry.permission,
			people: entry.people.size,
			memberships: entry.memberships,
			items: entry.items.size,
			examples: entry.examples,
		}));
		if (detailed)
			return {
				...totals,
				version: 2,
				scanned: {
					sampledPairs: this.sampledPairs,
					roleMemberships: this.roleMemberships,
					truncated: this.truncated,
				},
				membershipsGaining: this.gainingMemberships,
				membershipsLosing: this.losingMemberships,
				changes,
			};
		// Legacy scans retain their original units. They cannot show membership counts by
		// direction or permission, so signal the omission even when the sample was exhaustive.
		return {
			...totals,
			scanned: {
				memberships: this.sampledPairs + this.roleMemberships,
				mappedRolePeople: this.roleMemberships,
				truncated: this.truncated || this.roleMemberships > 0,
			},
			changes: changes.map(({ memberships: _, ...change }) => change),
		};
	}
}

export async function tenantRolesPreviewCommand(
	options: ResolvedOptions,
	params: CommandParams<"tenantRoles.preview">,
	detailed = false,
): Promise<ImpactReport | ImpactReportV2> {
	const customRoles = options.sharing.customRoles;
	const previewSet = customRoles?.preview;
	const countUsage = customRoles?.usage;
	if (!customRoles || typeof previewSet !== "function" || typeof countUsage !== "function")
		throw new ReadRefusal("UNSUPPORTED_COMMAND");
	if (new Set(params.roles.map(roleKey)).size !== params.roles.length)
		throw new ReadRefusal("POLICY_INVALID", { code: "DUPLICATE_ROLE" });
	const listed = await call(options, () => customRoles.list({ tenantId: params.tenantId }));
	if (!listed.ok) throw new ReadRefusal("NOT_FOUND");
	const preview = await call(options, () =>
		previewSet.call(customRoles, {
			tenantId: params.tenantId,
			roles: completeRoleSet(listed.roles, params.roles),
			expectedRevision: listed.revision,
			expectedGeneration: listed.generation,
		}),
	);
	// `list` may answer from a short-lived cache while `preview` reads the store, so the set may be
	// built from roles that have changed. The conflict drops that cache, and a retry lists the stored
	// roles.
	if (!preview.ok) {
		if (preview.code === "GENERATION_CONFLICT" || preview.code === "REVISION_CONFLICT")
			throw new ReadRefusal("BUSY");
		throw new ReadRefusal("INVALID_PARAMS", { code: preview.code });
	}
	// An older `@rolebook/sharing` ignores the two expected values and previews the stale set: a role
	// defined in between is missing from it and would be reported as removed.
	if (preview.revision !== listed.revision || preview.generation !== listed.generation)
		throw new ReadRefusal("BUSY");
	// Every role whose holders gain or lose a permission, including one that stays available with
	// changed rules; a status change that grants and withdraws nothing is not an impact.
	const changed: RoleChange[] = preview.changes
		.map((change) => ({
			tenantId: params.tenantId,
			resourceType: change.resourceType,
			label: change.name,
			gained: change.permissions.gained,
			lost: change.permissions.lost,
		}))
		.filter((change) => change.gained.length > 0 || change.lost.length > 0);
	const memberships = await roleMemberships(options, params.tenantId, changed);
	const tally = new ImpactTally();
	for (const change of changed) tally.role(change, countedMemberships(memberships, change));
	return tally.report(detailed);
}

async function enabled(options: ResolvedOptions, tenantId: string): Promise<boolean> {
	try {
		const answer = await options.isTenantEnabled(tenantId);
		if (typeof answer === "boolean") return answer;
	} catch (error) {
		// Match assertTenant's retryable failures without exposing the tenant or the host error.
		throw new ReadRefusal(retryableBeforeEffect(error) ? "BUSY" : "INTERNAL");
	}
	throw new ReadRefusal("INTERNAL");
}

/** Tenants whose custom roles `policies.previewCustomRoles` pages through for one preview. */
const MAX_CUSTOM_ROLE_PREVIEW_PAGES = 10;

export async function policyPreviewCommand(
	options: ResolvedOptions,
	params: CommandParams<"policy.preview">,
	detailed = false,
): Promise<ImpactReport | ImpactReportV2> {
	const sharing = options.sharing;
	const policies = sharing.policies;
	const sampler = options.previewSample;
	if (!policies || !sampler || typeof sharing.current !== "function")
		throw new ReadRefusal("UNSUPPORTED_COMMAND");
	const active = await call(options, () =>
		(sharing.current as NonNullable<typeof sharing.current>).call(sharing),
	);
	const base = await call(options, () => policies.readVersion({ digest: active.digest }));
	if (!base.ok) throw new ReadRefusal("INTERNAL");
	// The candidate is compared in memory: no draft version and no audit event are written.
	const candidate = {
		policy: {
			version: "console-preview",
			resources: base.policy.resources,
			roles: Object.fromEntries(
				Object.entries(params.document.roles).map(([name, role]) => [
					name,
					{
						scope: role.scope,
						...(role.inherits ? { inherits: role.inherits } : {}),
						rules: role.rules,
					},
				]),
			),
		} as unknown as RolebookPolicy,
	};
	const samples = await call(options, () => sampler());
	// Every contribution is kept per tenant, so a tenant disabled before release is dropped whole.
	const pairs: {
		readonly tenantId: string;
		readonly direction: "gain" | "lose";
		readonly permission: string;
		readonly person: ResourceRef;
		readonly resource: ResourceRef;
	}[] = [];
	const scans: {
		readonly tenantId: string;
		readonly pairs: number;
		readonly exhaustive: boolean;
	}[] = [];
	for (const sample of samples) {
		// A tenant the console may not act in is never read.
		if (!(await enabled(options, sample.tenantId))) continue;
		const impact = await call(options, () =>
			policies.previewImpact({
				candidate,
				tenantId: sample.tenantId,
				sample: {
					subjects: sample.subjects,
					resourceType: sample.resourceType,
					perSubjectLimit: sample.perSubjectLimit,
				},
			}),
		);
		if (!impact.ok) throw new ReadRefusal("INVALID_PARAMS", { code: impact.code });
		scans.push({
			tenantId: sample.tenantId,
			pairs: impact.summary.pairsEvaluated,
			exhaustive: impact.exhaustive,
		});
		for (const change of impact.changes) {
			if (change.before.allowed === change.after.allowed) continue;
			pairs.push({
				tenantId: sample.tenantId,
				direction: change.after.allowed ? "gain" : "lose",
				permission: change.permission,
				person: change.subject,
				resource: change.resource,
			});
		}
	}
	// Custom roles whose availability or permissions the candidate changes, in every tenant that
	// has custom roles: their holders gain or lose what the role granted.
	const roles: RoleChange[] = [];
	// The same changes by tenant, in the order each tenant was first seen.
	const rolesByTenant = new Map<string, RoleChange[]>();
	let rolesTruncated = false;
	if (typeof policies.previewCustomRoles === "function") {
		let cursor: string | undefined;
		for (let page = 0; ; page += 1) {
			if (page === MAX_CUSTOM_ROLE_PREVIEW_PAGES) {
				rolesTruncated = true;
				break;
			}
			const listed = await call(options, () =>
				policies.previewCustomRoles({
					candidate,
					limit: 100,
					...(cursor === undefined ? {} : { cursor }),
				}),
			);
			if (!listed.ok) throw new ReadRefusal("INVALID_PARAMS", { code: listed.code });
			for (const tenant of listed.tenants) {
				if (!(await enabled(options, tenant.tenantId))) continue;
				for (const role of tenant.roles) {
					if (role.permissions.gained.length === 0 && role.permissions.lost.length === 0) continue;
					const change: RoleChange = {
						tenantId: tenant.tenantId,
						resourceType: role.resourceType,
						label: role.name,
						gained: role.permissions.gained,
						lost: role.permissions.lost,
					};
					roles.push(change);
					const tenantRoles = rolesByTenant.get(change.tenantId);
					if (tenantRoles) tenantRoles.push(change);
					else rolesByTenant.set(change.tenantId, [change]);
				}
			}
			cursor = listed.nextCursor;
			if (cursor === undefined) break;
		}
	}
	const counted = new Map<string, Map<string, number>>();
	for (const [tenantId, tenantRoles] of rolesByTenant)
		counted.set(tenantId, await roleMemberships(options, tenantId, tenantRoles));
	// Asked again just before release: a tenant disabled during the preview is not disclosed.
	const released = new Set<string>();
	for (const tenantId of new Set([...scans, ...roles].map((entry) => entry.tenantId)))
		if (await enabled(options, tenantId)) released.add(tenantId);
	const tally = new ImpactTally();
	if (rolesTruncated) tally.markTruncated();
	for (const scan of scans)
		if (released.has(scan.tenantId)) tally.scannedPairs(scan.pairs, scan.exhaustive);
	for (const pair of pairs)
		if (released.has(pair.tenantId))
			tally.pair(pair.tenantId, pair.direction, pair.permission, pair.person, pair.resource);
	for (const role of roles)
		if (released.has(role.tenantId))
			tally.role(role, countedMemberships(counted.get(role.tenantId), role));
	return tally.report(detailed);
}
