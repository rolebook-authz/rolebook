// Executable authority-profile contract (ROLEBOOK-88 §5, acceptance S11), with a demonstration
// in-memory adapter. The adapter is test-only. Passing this contract shows that the contract can
// tell an honest producer from each of the specific dishonest ones below; it does not qualify any
// production source. A production adapter is qualified by running an equivalent contract against
// its real source, with that source's own oracle. The residual assumption stays: the service
// trusts a qualified adapter's `complete: true`.
//
// The profile this contract states, clause by clause:
// - existing pair: a subject and resource that both exist in the requested tenant load `complete`;
// - well formed: `complete` bytes are a P1 document;
// - assignments: every grant held by the subject or a team it belongs to in that tenant, denies
//   included, and nothing else;
// - memberships: exactly the subject's teams in that tenant, as flat principals;
// - ancestry: the resource's complete chain in that tenant, immediate parent first;
// - resource attributes: exactly the tenant's stored resource attributes;
// - subject attributes: exactly the tenant's stored user attributes;
// - context: exactly the tenant's stored context, and nothing from another source;
// - observedAtMs: read during the load, from the source clock;
// - sourceRevision: `r<n>`, where n is the source's commit counter at the time of the load;
// - scope echo: `scopeId` is the requested scope;
// - isolation: another tenant's resources and users are `not_found`, also when their ids collide
//   with ids in this tenant;
// - confirmed absence: a resource missing from the tenant is `not_found`;
// - unavailable: an unreachable source is `unavailable`, never `not_found` or empty authority.

import { parseP1 } from "@rolebook/scalars-p1";
import type {
	AuthorityLoadInput,
	AuthorityLoadResult,
	AuthorityProvider,
	Ref,
} from "../../src/index.js";

export const MEMORY_PROFILE = "rolebook-test/memory-directory/v1";

type Scalar = string | boolean | number | null;

interface Grant {
	readonly subject: Ref;
	readonly role: string;
	readonly scope: Ref;
	readonly appliesTo: "self" | "descendants";
}

interface Resource {
	readonly ref: Ref;
	/** Immediate parent first. */
	readonly ancestors: readonly Ref[];
	readonly attributes: Readonly<Record<string, Scalar>>;
}

interface User {
	readonly attributes: Readonly<Record<string, Scalar>>;
}

/** One tenant's authoritative tables. The tenant id is the decision-service scope id. */
export interface Tenant {
	readonly users: Readonly<Record<string, User>>;
	readonly teams: Readonly<Record<string, readonly string[]>>;
	readonly grants: readonly Grant[];
	readonly resources: readonly Resource[];
	readonly context: Readonly<Record<string, Scalar>>;
}

export interface Directory {
	readonly tenants: Readonly<Record<string, Tenant>>;
	online: boolean;
	/** The source's commit counter; `sourceRevision` is `r<revision>` at load time. */
	revision: number;
}

/** Each fault breaks exactly one clause, so each has its own negative witness. */
export interface AdapterFaults {
	/** Omits deny-only roles from the document, as a careless projection might. */
	readonly dropDenyRoles?: readonly string[];
	/** Looks grants up by holder id in every tenant, although resources are scoped. */
	readonly globalGrants?: boolean;
	/** Looks team memberships up by user id in every tenant. */
	readonly globalMemberships?: boolean;
	/** Omits team memberships. */
	readonly dropPrincipals?: boolean;
	/** Looks resources up in every tenant instead of the requested one. */
	readonly globalResources?: boolean;
	/** Accepts a user that exists in any tenant. */
	readonly globalUsers?: boolean;
	/** Reads subject attributes from the first tenant that has a user with that id. */
	readonly globalSubjectAttributes?: boolean;
	/** Reads context from this tenant instead of the requested one. */
	readonly contextFromTenant?: string;
	/** Reports these existing users as not found. */
	readonly notFoundFor?: readonly string[];
	readonly reverseAncestry?: boolean;
	readonly truncateAncestry?: boolean;
	readonly dropResourceAttributes?: boolean;
	/** Reuses the first observation time instead of reading the clock per load. */
	readonly cachedObservedAt?: boolean;
	/** Reports the revision the adapter saw when it was created. */
	readonly frozenRevision?: boolean;
	/** Echoes this scope instead of the requested one. */
	readonly echoScope?: string;
	/** Reports a missing resource as a complete, empty authority. */
	readonly missingAsEmpty?: boolean;
	/** Reports an offline source as a complete, empty authority. */
	readonly offlineAsEmpty?: boolean;
	/** Reports an offline source as confirmed absence. */
	readonly offlineAsNotFound?: boolean;
	/** Prefixes a byte-order mark, which P1 refuses. */
	readonly malformedBytes?: boolean;
}

const sameRef = (left: Ref, right: Ref): boolean =>
	left.type === right.type && left.id === right.id;

/**
 * The adapter's documented source-to-P1 serialization boundary: only strings, booleans, null,
 * safe integers, arrays and plain objects are serialized, and anything else is refused before
 * bytes are produced. No fractional or unsafe number is ever stringified from a native value.
 */
export function serializeP1(value: unknown): Uint8Array {
	const check = (node: unknown): void => {
		if (node === null || typeof node === "string" || typeof node === "boolean") return;
		if (typeof node === "number") {
			if (!Number.isSafeInteger(node) || Object.is(node, -0))
				throw new TypeError("unserializable number");
			return;
		}
		if (Array.isArray(node)) return node.forEach(check);
		if (typeof node === "object" && Object.getPrototypeOf(node) === Object.prototype)
			return Object.values(node as object).forEach(check);
		throw new TypeError("unserializable value");
	};
	check(value);
	return new TextEncoder().encode(JSON.stringify(value));
}

function emptyDocument(input: AuthorityLoadInput, observedAtMs: number, revision: number): unknown {
	return {
		authorityProfileId: MEMORY_PROFILE,
		scopeId: input.scopeId,
		modelId: input.modelId,
		policyGeneration: input.policyGeneration,
		policyDigest: input.policyDigest,
		observedAtMs,
		sourceRevision: `r${revision}`,
		complete: true,
		binding: { subject: { ...input.subject }, assignments: [] },
		resource: { ref: { ...input.resource }, ancestors: [], attributes: {} },
	};
}

function teamsOf(tenants: readonly Tenant[], userId: string): Ref[] {
	const ids = new Set<string>();
	for (const tenant of tenants)
		for (const [id, members] of Object.entries(tenant.teams))
			if (members.includes(userId)) ids.add(id);
	return [...ids].sort().map((id) => ({ type: "team", id }));
}

export function createMemoryAdapter(
	directory: Directory,
	now: () => number,
	faults: AdapterFaults = {},
): AuthorityProvider {
	const revisionAtCreation = directory.revision;
	let firstObservation: number | undefined;
	const all = (): Tenant[] => Object.values(directory.tenants);
	const complete = (document: unknown): AuthorityLoadResult => {
		const bytes = serializeP1(document);
		return {
			kind: "complete",
			bytes: faults.malformedBytes ? Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes) : bytes,
		};
	};
	return {
		load: async (input: AuthorityLoadInput): Promise<AuthorityLoadResult> => {
			if (!directory.online) {
				if (faults.offlineAsEmpty) return complete(emptyDocument(input, now(), directory.revision));
				return faults.offlineAsNotFound ? { kind: "not_found" } : { kind: "unavailable" };
			}
			const scoped = directory.tenants[input.scopeId];
			const tenant = faults.globalResources
				? all().find((candidate) =>
						candidate.resources.some((resource) => sameRef(resource.ref, input.resource)),
					)
				: scoped;
			const resource = tenant?.resources.find((candidate) =>
				sameRef(candidate.ref, input.resource),
			);
			if (tenant === undefined || resource === undefined)
				return faults.missingAsEmpty && scoped !== undefined
					? complete(emptyDocument(input, now(), directory.revision))
					: { kind: "not_found" };
			const userId = input.subject.id;
			const userTenants = faults.globalUsers ? all() : [tenant];
			if (
				input.subject.type !== "user" ||
				!userTenants.some((candidate) => Object.hasOwn(candidate.users, userId)) ||
				(faults.notFoundFor ?? []).includes(userId)
			)
				return { kind: "not_found" };
			const attributeTenant = faults.globalSubjectAttributes
				? all().find((candidate) => Object.hasOwn(candidate.users, userId))
				: tenant;
			const user = attributeTenant?.users[userId] ?? { attributes: {} };
			const teams = teamsOf(faults.globalMemberships ? all() : [tenant], userId);
			const holders = [input.subject, ...teams];
			const assignments = (faults.globalGrants ? all() : [tenant])
				.flatMap((candidate) => candidate.grants)
				.filter((grant) => holders.some((holder) => sameRef(holder, grant.subject)))
				.filter((grant) => !(faults.dropDenyRoles ?? []).includes(grant.role))
				.map((grant) => ({
					subject: { ...grant.subject },
					role: grant.role,
					scope: { resource: { ...grant.scope }, appliesTo: grant.appliesTo },
				}));
			const contextTenant =
				faults.contextFromTenant === undefined
					? tenant
					: (directory.tenants[faults.contextFromTenant] as Tenant);
			const binding: Record<string, unknown> = {
				subject: { type: "user", id: userId, attributes: { ...user.attributes } },
				assignments,
				context: { ...contextTenant.context },
			};
			if (!faults.dropPrincipals && teams.length > 0) binding["principals"] = teams;
			let ancestors = resource.ancestors.map((ancestor) => ({ ...ancestor }));
			if (faults.reverseAncestry) ancestors = ancestors.reverse();
			if (faults.truncateAncestry) ancestors = ancestors.slice(0, 1);
			let observedAtMs = now();
			if (faults.cachedObservedAt) {
				firstObservation ??= observedAtMs;
				observedAtMs = firstObservation;
			}
			return complete({
				authorityProfileId: MEMORY_PROFILE,
				scopeId: faults.echoScope ?? input.scopeId,
				modelId: input.modelId,
				policyGeneration: input.policyGeneration,
				policyDigest: input.policyDigest,
				observedAtMs,
				sourceRevision: `r${faults.frozenRevision ? revisionAtCreation : directory.revision}`,
				complete: true,
				binding,
				resource: {
					ref: { ...resource.ref },
					ancestors,
					attributes: faults.dropResourceAttributes ? {} : { ...resource.attributes },
				},
			});
		},
	};
}

const LIMITS = {
	maxBytes: 1048576,
	maxDepth: 32,
	maxValues: 65536,
	maxObjectMembers: 4096,
	maxArrayEntries: 4096,
	maxStringBytes: 16384,
};

function key(value: unknown): string {
	return JSON.stringify(value, (_key, node: unknown) =>
		node !== null && typeof node === "object" && !Array.isArray(node)
			? Object.fromEntries(
					Object.entries(node as object).sort(([left], [right]) => (left < right ? -1 : 1)),
				)
			: node,
	);
}

function input(scopeId: string, subject: Ref, resource: Ref): AuthorityLoadInput {
	return {
		scopeId,
		actorId: "contract-runner",
		subject,
		resource,
		permission: `${resource.type}:read`,
		modelId: "model-main",
		policyGeneration: "policy-1",
		policyDigest: "0".repeat(64),
		requestId: "0".repeat(32),
		signal: new AbortController().signal,
		deadlineMonotonicMs: 0,
	};
}

function reader(root: unknown): (...path: string[]) => unknown {
	return (...path) =>
		path.reduce<unknown>(
			(node, segment) =>
				node !== null && typeof node === "object"
					? (node as Record<string, unknown>)[segment]
					: undefined,
			root,
		);
}

/**
 * Runs the contract against `provider` with an independent oracle computed from `directory`.
 * `clock` must be the source clock the adapter reads and must advance between readings. The run
 * commits to the source (it advances `directory.revision`) before every existing-pair load.
 * Returns violation descriptions; an empty list means the provider met every clause.
 */
export async function runAuthorityProfileContract(
	provider: AuthorityProvider,
	directory: Directory,
	clock: { readonly now: () => number },
): Promise<string[]> {
	const violations: string[] = [];
	const tenantIds = Object.keys(directory.tenants);
	for (const scopeId of tenantIds) {
		const tenant = directory.tenants[scopeId] as Tenant;
		const userIds = Object.keys(tenant.users);
		for (const userId of userIds)
			for (const resource of tenant.resources) {
				const subject = { type: "user", id: userId };
				directory.revision++;
				const started = clock.now();
				const result = await provider.load(input(scopeId, subject, resource.ref));
				const ended = clock.now();
				if (result.kind !== "complete") {
					violations.push(`${scopeId}/${userId}/${resource.ref.id}: existing pair not complete`);
					continue;
				}
				const parsed = parseP1(result.bytes, LIMITS);
				if (!parsed.ok) {
					violations.push(`${scopeId}: not P1 (${parsed.error.code})`);
					continue;
				}
				const get = reader(parsed.value);
				const teams = teamsOf([tenant], userId);
				const holders = [subject, ...teams];
				const expected = tenant.grants
					.filter((grant) => holders.some((holder) => sameRef(holder, grant.subject)))
					.map((grant) =>
						key({
							subject: grant.subject,
							role: grant.role,
							scope: { resource: grant.scope, appliesTo: grant.appliesTo },
						}),
					)
					.sort();
				const actual = ((get("binding", "assignments") ?? []) as unknown[]).map(key).sort();
				if (key(actual) !== key(expected))
					violations.push(`${scopeId}/${userId}: assignments incomplete or extra`);
				const principals = ((get("binding", "principals") ?? []) as unknown[]).map(key).sort();
				if (key(principals) !== key(teams.map(key).sort()))
					violations.push(`${scopeId}/${userId}: memberships incomplete or extra`);
				if (key(get("resource", "ancestors")) !== key(resource.ancestors))
					violations.push(`${scopeId}/${resource.ref.id}: ancestry incomplete or unordered`);
				if (key(get("resource", "attributes")) !== key(resource.attributes))
					violations.push(`${scopeId}/${resource.ref.id}: resource attributes differ from source`);
				const user = tenant.users[userId] as User;
				if (key(get("binding", "subject", "attributes") ?? {}) !== key(user.attributes))
					violations.push(`${scopeId}/${userId}: subject attributes differ from source`);
				if (key(get("binding", "context") ?? {}) !== key(tenant.context))
					violations.push(`${scopeId}: context differs from source`);
				if (get("sourceRevision") !== `r${directory.revision}`)
					violations.push(`${scopeId}: sourceRevision is not the source revision at load`);
				if (get("scopeId") !== scopeId) violations.push(`${scopeId}: scope not echoed`);
				const observed = get("observedAtMs");
				if (typeof observed !== "number" || observed < started || observed > ended)
					violations.push(`${scopeId}: observedAtMs is not the load's observation time`);
			}
		// Isolation. A resource of another tenant whose ref does not exist here is probed with
		// this tenant's subjects AND the other tenant's own subjects: a pair that is entirely valid
		// in the other tenant is the witness for an adapter that ignores the requested scope.
		for (const otherId of tenantIds.filter((id) => id !== scopeId)) {
			const other = directory.tenants[otherId] as Tenant;
			const subjects = [...new Set([...userIds, ...Object.keys(other.users)])];
			const foreign = other.resources.filter(
				(resource) => !tenant.resources.some((own) => sameRef(own.ref, resource.ref)),
			);
			for (const resource of foreign) {
				let leaked = false;
				for (const userId of subjects) {
					const result = await provider.load(
						input(scopeId, { type: "user", id: userId }, resource.ref),
					);
					if (result.kind !== "not_found") leaked = true;
				}
				if (leaked) violations.push(`${scopeId}: leaks ${otherId} resource ${resource.ref.id}`);
			}
			for (const userId of Object.keys(other.users).filter((id) => !userIds.includes(id))) {
				const resource = tenant.resources[0] as Resource;
				const result = await provider.load(
					input(scopeId, { type: "user", id: userId }, resource.ref),
				);
				if (result.kind !== "not_found")
					violations.push(`${scopeId}: leaks ${otherId} user ${userId}`);
			}
		}
		const missing = await provider.load(
			input(
				scopeId,
				{ type: "user", id: userIds[0] as string },
				{ type: "project", id: "no-such-resource" },
			),
		);
		if (missing.kind !== "not_found")
			violations.push(`${scopeId}: missing resource is not confirmed absent`);
	}
	// An unavailable source is never confirmed absence and never a complete empty authority.
	const wasOnline = directory.online;
	directory.online = false;
	const firstScope = tenantIds[0] as string;
	const firstTenant = directory.tenants[firstScope] as Tenant;
	const offline = await provider.load(
		input(
			firstScope,
			{ type: "user", id: Object.keys(firstTenant.users)[0] as string },
			(firstTenant.resources[0] as Resource).ref,
		),
	);
	directory.online = wasOnline;
	if (offline.kind !== "unavailable") violations.push("offline source is not reported unavailable");
	return violations;
}
