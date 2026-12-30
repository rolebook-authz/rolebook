import type { ResourceRef } from "@rolebook/core";
import type {
	GroupPrincipalRef,
	InvitationRecipient,
	TenantIdentityAdapter,
	TenantPrincipal,
	TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import {
	groupPrincipal,
	HierarchyUnavailableError,
	MAX_GROUP_PRINCIPALS,
	sameRef,
	validOpaqueId,
} from "@rolebook/sharing";
import {
	encodeDirectTeamIds,
	factsForLineage,
	GROUP_LINEAGE_FACT_TYPE,
	type GroupLineageResolution,
	lineageGroupPrincipals,
	lineageUnavailableReason,
	MAX_BINDING_ASSIGNMENTS,
	resolveGroupLineage,
} from "@rolebook/sharing/internal/transaction-runtime";

/** The default subject type of a team principal. */
export const TEAM_SUBJECT_TYPE = "team";

/**
 * Fact type for a team membership that authorized a sharing mutation. The storage adapter's
 * authorization-fact fence must lock and recheck it; see `createPostgresTeamFences()`.
 */
export const TEAM_MEMBERSHIP_AUTHORIZATION_FACT = "rolebook.teams.team-member.v1";

/**
 * Fact type for the complete set of teams a subject belonged to when a sharing mutation was
 * authorized. `withTeams()` attaches exactly one to every eligible individual, even one with no
 * teams, so a team joined after preflight cannot go unnoticed: the authorization-fact fence
 * recomputes the set inside the write transaction and restarts the mutation when it differs. Its
 * `values` are `teamType` and `teamIds`, the set as `encodeTeamSet()` writes it.
 */
export const TEAM_SET_AUTHORIZATION_FACT = "rolebook.teams.team-set.v1";

/** The most teams one subject may belong to in a tenant: Rolebook's principal cap. */
export const MAX_TEAMS_PER_SUBJECT: typeof MAX_GROUP_PRINCIPALS = MAX_GROUP_PRINCIPALS;

/**
 * A team principal. It is flat (a team never contains another team), it can hold resource
 * memberships and receive subject-bound invitations, and it never acts or owns a resource. Its
 * compile-time brand keeps it out of ownership paths typed with `OwnerRef`.
 */
export type TeamRef = GroupPrincipalRef;

/** Answers which teams a subject currently belongs to in one tenant. */
export interface TeamDirectory {
	/**
	 * The subject's current teams in exactly this tenant: never derived from an active
	 * organization or session. Implementations return a bounded, deduplicated, frozen list and
	 * throw `TeamDirectoryError` on a malformed record or more than `MAX_TEAMS_PER_SUBJECT` teams,
	 * because silently dropping a team could drop a deny. A team subject has no teams (teams never
	 * nest); a subject type the directory does not answer for throws `UNSUPPORTED_SUBJECT_TYPE`
	 * rather than reporting none, for the same reason.
	 */
	teamsOf(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<readonly TeamRef[]>;
}

/** A directory that can also confirm a team exists in a tenant, to admit it as a grant target. */
export interface TeamRegistry extends TeamDirectory {
	/**
	 * True only for the exact ID `teamsOf()` reports for the team. Memberships compare IDs as exact
	 * strings, so another spelling the store would coerce to the same team (letter case, leading
	 * zeros) must be refused: a grant stored under it would never reach the team's members.
	 */
	teamExists(input: { readonly tenantId: string; readonly team: ResourceRef }): Promise<boolean>;
}

/** One page of a team's direct members. */
export interface TeamMembersPage {
	/** Individual subjects, ordered by subject ID as exact strings in the database's binary order. */
	readonly members: readonly ResourceRef[];
	/** The last returned subject ID; the next page starts strictly after it. Absent when exhausted. */
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

/**
 * Pages the individual subjects that are direct members of one team, for impact counting. A
 * separate capability, so a `TeamDirectory` or `TeamRegistry` implementation stays valid without
 * it.
 *
 * It is a trusted server-side directory API, like `teamsOf`: it performs no authorization. The
 * caller must authorize the request before calling it, and must not accept `cursor` from an
 * untrusted client, because the cursor is the last returned subject ID, neither sealed nor bound
 * to the tenant or team. It is not a "who can access this resource" query.
 */
export interface TeamMemberDirectory {
	/**
	 * The individual subjects that are direct members of exactly this team in exactly this tenant,
	 * ordered by subject ID as exact strings in the database's binary order, at most `limit` (an
	 * integer from 1 to 100, otherwise `TeamDirectoryError` `INVALID_LIMIT`). Teams are flat:
	 * no team is ever returned and nothing is expanded. A team that does not exist in the tenant, a
	 * team of another tenant, or a group of another type gives an empty exhausted page. A malformed
	 * row fails the whole call with `TEAM_RECORD_INVALID`; so does a cursor that is not a valid
	 * opaque ID.
	 */
	membersOf(input: {
		readonly tenantId: string;
		readonly group: ResourceRef;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<TeamMembersPage>;
}

export type TeamDirectoryErrorCode =
	| "TEAM_RECORD_INVALID"
	| "TOO_MANY_TEAMS"
	| "UNSUPPORTED_SUBJECT_TYPE"
	| "INVALID_LIMIT";

/** A team lookup that cannot be answered completely. Callers must treat it as a denial. */
export class TeamDirectoryError extends Error {
	readonly code: TeamDirectoryErrorCode;

	constructor(code: TeamDirectoryErrorCode, message: string) {
		super(message);
		this.name = "TeamDirectoryError";
		this.code = code;
	}
}

/**
 * Validate team IDs read from an authoritative store into the directory's output shape: each a
 * bounded opaque ID, at most `MAX_TEAMS_PER_SUBJECT` distinct teams, deduplicated in first-seen
 * order, frozen. Anything else throws `TeamDirectoryError`.
 */
export function teamRefsFromIds(
	ids: readonly unknown[],
	teamType: string = TEAM_SUBJECT_TYPE,
): readonly TeamRef[] {
	const seen = new Set<string>();
	const teams: TeamRef[] = [];
	for (const id of ids) {
		if (!validOpaqueId(id))
			throw new TeamDirectoryError("TEAM_RECORD_INVALID", "a team record has a malformed ID");
		if (seen.has(id)) continue;
		seen.add(id);
		if (teams.length === MAX_TEAMS_PER_SUBJECT)
			throw new TeamDirectoryError(
				"TOO_MANY_TEAMS",
				`a subject may belong to at most ${MAX_TEAMS_PER_SUBJECT} teams in one tenant`,
			);
		teams.push(groupPrincipal({ type: teamType, id }));
	}
	return Object.freeze(teams);
}

/**
 * Call a directory and validate what it returns, whatever its implementation: a dense array of at
 * most `MAX_TEAMS_PER_SUBJECT` distinct references of `teamType`, none equal to the subject. Each
 * reference is read once and copied. A malformed answer throws `TeamDirectoryError`.
 */
export async function resolveTeams(
	directory: TeamDirectory,
	input: { readonly tenantId: string; readonly subject: ResourceRef },
	teamType: string = TEAM_SUBJECT_TYPE,
): Promise<readonly TeamRef[]> {
	const subject = Object.freeze({ type: input.subject.type, id: input.subject.id });
	const answer: unknown = await directory.teamsOf(
		Object.freeze({ tenantId: input.tenantId, subject }),
	);
	if (!Array.isArray(answer))
		throw new TeamDirectoryError("TEAM_RECORD_INVALID", "a team directory must return an array");
	const ids: unknown[] = [];
	for (let index = 0; index < answer.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(answer, String(index));
		if (!descriptor || !("value" in descriptor))
			throw new TeamDirectoryError("TEAM_RECORD_INVALID", "a team directory returned a hole");
		let type: unknown;
		let id: unknown;
		try {
			({ type, id } = descriptor.value as ResourceRef);
		} catch {
			throw new TeamDirectoryError("TEAM_RECORD_INVALID", "a team reference is unreadable");
		}
		if (type !== teamType || (typeof id === "string" && sameRef({ type, id }, subject)))
			throw new TeamDirectoryError("TEAM_RECORD_INVALID", "a team reference is malformed");
		ids.push(id);
	}
	return teamRefsFromIds(ids, teamType);
}

/**
 * The canonical encoding of a team set, carried as `values.teamIds` of a
 * `TEAM_SET_AUTHORIZATION_FACT`: a JSON array of the distinct team IDs in ascending UTF-16 code-unit
 * order. A fence compares this encoding of the set it reads in the write transaction with the
 * fact's, so the order the store returns rows in does not matter.
 */
export function encodeTeamSet(teamIds: readonly string[]): string {
	return JSON.stringify([...new Set(teamIds)].sort((left, right) => (left < right ? -1 : 1)));
}

/** The principal set one request binds and reads with. */
export interface PrincipalSet {
	readonly subject: ResourceRef;
	/** The group principals to pass as `principals` to Rolebook's `bind()`. */
	readonly principals: readonly TeamRef[];
	/** The subject first, then its teams: `requestingPrincipals` for sharing reads. */
	readonly requestingPrincipals: readonly ResourceRef[];
}

/**
 * Build the principal set for `bind()` and the sharing reads from a subject and its teams. Teams
 * must be distinct, bounded, and different from the subject; anything else throws.
 */
export function principalSet(input: {
	readonly subject: ResourceRef;
	readonly teams: readonly ResourceRef[];
}): PrincipalSet {
	const subject = Object.freeze({ type: input.subject.type, id: input.subject.id });
	if (!validOpaqueId(subject.type) || !validOpaqueId(subject.id))
		throw new TypeError("a principal set requires a well-formed subject");
	const principals: TeamRef[] = [];
	// Linear: a Set of exact (type, id) keys, and the cap checked as each team is added, so an
	// oversized list is refused at its 65th entry rather than after a quadratic scan of all of it.
	const seen = new Set<string>();
	for (const team of input.teams) {
		if (principals.length === MAX_TEAMS_PER_SUBJECT)
			throw new RangeError(`a principal set carries at most ${MAX_TEAMS_PER_SUBJECT} teams`);
		const ref = groupPrincipal(team);
		if (sameRef(ref, subject)) throw new TypeError("a team cannot be its own subject");
		// Length-prefixed, so no (type, id) pair can collide with another's key.
		const key = `${ref.type.length}:${ref.type}${ref.id}`;
		if (seen.has(key)) throw new TypeError("a principal set cannot repeat a team");
		seen.add(key);
		principals.push(ref);
	}
	return Object.freeze({
		subject,
		principals: Object.freeze(principals),
		requestingPrincipals: Object.freeze([subject, ...principals]),
	});
}

export interface TeamIdentityOptions {
	/** Current team membership and team existence, by explicit tenant. */
	readonly teams: TeamRegistry;
	/** Defaults to `"team"`. Must differ from every individual subject type. */
	readonly teamType?: string;
	/** The tenant scope type a resolved team principal reports. Defaults to `"workspace"`. */
	readonly workspaceResourceType?: string;
	/** Defaults to `TEAM_MEMBERSHIP_AUTHORIZATION_FACT`. */
	readonly authorizationFactType?: string;
	/** Defaults to `TEAM_SET_AUTHORIZATION_FACT`. Must differ from `authorizationFactType`. */
	readonly teamSetFactType?: string;
}

/**
 * Wrap an identity adapter so principals carry their current teams, and teams resolve as group
 * targets that can be granted or invited but never act or own.
 *
 * For an individual, the base adapter decides eligibility first; teams are looked up only for an
 * eligible principal, and every team adds a `TEAM_MEMBERSHIP_AUTHORIZATION_FACT` so a mutation the
 * team may have authorized is fenced by the storage adapter's authorization-fact fence. One
 * `TEAM_SET_AUTHORIZATION_FACT` with the complete team set, empty or not, fences the teams the
 * subject joins after preflight. For a team subject, the registry's `teamExists` decides
 * eligibility in the explicit tenant.
 */
export function withTeams(
	identity: TenantIdentityAdapter,
	options: TeamIdentityOptions,
): TenantIdentityAdapter {
	const { teams } = options;
	const teamType = options.teamType ?? TEAM_SUBJECT_TYPE;
	const workspaceResourceType = options.workspaceResourceType ?? "workspace";
	const factType = options.authorizationFactType ?? TEAM_MEMBERSHIP_AUTHORIZATION_FACT;
	const teamSetFactType = options.teamSetFactType ?? TEAM_SET_AUTHORIZATION_FACT;
	for (const [name, value] of [
		["teamType", teamType],
		["workspaceResourceType", workspaceResourceType],
		["authorizationFactType", factType],
		["teamSetFactType", teamSetFactType],
	] as const) {
		if (!validOpaqueId(value)) throw new TypeError(`${name} must be a bounded identifier`);
	}
	if (teamSetFactType === factType)
		throw new TypeError("teamSetFactType must differ from authorizationFactType");

	async function resolveTeamPrincipal(tenantId: string, team: ResourceRef) {
		const subject = Object.freeze({ type: team.type, id: team.id });
		const exists =
			validOpaqueId(subject.id) && (await teams.teamExists({ tenantId, team: subject }));
		return Object.freeze({
			eligible: exists === true,
			subject,
			tenantScope: Object.freeze({ type: workspaceResourceType, id: tenantId }),
			assignments: Object.freeze([]),
			group: true,
		}) satisfies TenantPrincipal;
	}

	async function resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal> {
		const { tenantId, subject } = input;
		if (subject.type === teamType) return resolveTeamPrincipal(tenantId, subject);
		const base = await identity.resolvePrincipal({ tenantId, subject });
		// A group principal from an inner wrapper (another team type) passes through untouched: groups
		// never nest, never act, and never gain teams or facts, and rebuilding it would drop its flag.
		if (base.group === true) return base;
		const {
			eligible,
			subject: baseSubject,
			tenantScope,
			assignments,
			assignmentExpiries,
			authorizationFacts,
			attributes,
			groups: baseGroups,
		} = base;
		if (eligible !== true) return base;
		// A base principal with assignments but no subject facts cannot be fenced; adding team facts would
		// hide that from the sharing module's own check, so refuse it outright.
		// Only a subject-scoped fact (no group) can fence the subject's own assignments; group facts
		// fence group memberships and say nothing about them.
		if (
			assignments.length > 0 &&
			!(authorizationFacts ?? []).some((fact) => fact.group === undefined)
		)
			return Object.freeze({ ...base, eligible: false });
		const current = await resolveTeams(teams, { tenantId, subject: baseSubject }, teamType);
		const canonical = Object.freeze({ type: baseSubject.type, id: baseSubject.id });
		const teamFacts: TransactionalAuthorizationFact[] = current.map((team) =>
			Object.freeze({
				type: factType,
				tenantId,
				subject: canonical,
				values: Object.freeze({ teamType: team.type, teamId: team.id }),
				group: team,
			}),
		);
		// Subject-scoped, so it travels with every mutation. It is added only after the check above, so
		// it never stands in for the base adapter's own subject facts.
		const teamSetFact: TransactionalAuthorizationFact = Object.freeze({
			type: teamSetFactType,
			tenantId,
			subject: canonical,
			values: Object.freeze({
				teamType,
				teamIds: encodeTeamSet(current.map((team) => team.id)),
			}),
		});
		const facts = [...(authorizationFacts ?? []), ...teamFacts, teamSetFact];
		// Groups the base adapter already reports are kept; teams are added after them. The merged
		// list is still bounded, and the sharing module validates it once more.
		const groups: ResourceRef[] = [...(baseGroups ?? [])];
		for (const team of current)
			if (!groups.some((existing) => sameRef(existing, team))) groups.push(team);
		if (groups.length > MAX_TEAMS_PER_SUBJECT)
			throw new TeamDirectoryError(
				"TOO_MANY_TEAMS",
				`a subject may belong to at most ${MAX_TEAMS_PER_SUBJECT} groups in one tenant`,
			);
		return Object.freeze({
			eligible,
			subject: baseSubject,
			tenantScope,
			assignments,
			...(assignmentExpiries === undefined ? {} : { assignmentExpiries }),
			authorizationFacts: Object.freeze(facts),
			...(attributes === undefined ? {} : { attributes }),
			...(groups.length === 0 ? {} : { groups: Object.freeze(groups) }),
		});
	}

	async function matchesInvitationRecipient(input: {
		readonly tenantId: string;
		readonly principal: TenantPrincipal;
		readonly recipient: InvitationRecipient;
	}): Promise<boolean> {
		const { tenantId, principal, recipient } = input;
		if (recipient.type !== "subject" || recipient.subject.type !== teamType)
			return identity.matchesInvitationRecipient(input);
		if (principal.group === true || principal.eligible !== true) return false;
		const team = Object.freeze({ type: recipient.subject.type, id: recipient.subject.id });
		// The accepting member must still be a current tenant member and a current team member.
		const self = Object.freeze({ type: "subject" as const, subject: principal.subject });
		if (!(await identity.matchesInvitationRecipient({ tenantId, principal, recipient: self })))
			return false;
		const current = await resolveTeams(teams, { tenantId, subject: principal.subject }, teamType);
		return current.some((candidate) => sameRef(candidate, team));
	}

	return Object.freeze({ resolvePrincipal, matchesInvitationRecipient });
}

/**
 * Preflight source for `withTeamLineage`. The storage adapter recomputes the same resolution
 * inside the write transaction; this read only attaches the facts the mutation carries. A remote
 * identity host does not qualify.
 */
export interface TeamLineageSource {
	readonly profileId: string;
	readonly teamType: string;
	/** Explicit declaration. `teamIdsGloballyUnique` is not this value. */
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	/** Tenant scope type for a team grant or invitation target. Defaults to `workspace`. */
	readonly workspaceResourceType?: string;
	teamExists(input: { readonly tenantId: string; readonly team: ResourceRef }): Promise<boolean>;
	/** Lifecycle generation from the same snapshot as `resolve`, or `"absent"`. */
	readGraphToken(input: { readonly tenantId: string }): Promise<string>;
	resolve(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<GroupLineageResolution>;
}

function compareRefs(left: ResourceRef, right: ResourceRef): number {
	if (left.type !== right.type) return left.type < right.type ? -1 : 1;
	if (left.id !== right.id) return left.id < right.id ? -1 : 1;
	return 0;
}

/**
 * The public wrapper over the shared resolver. Callers pass a transaction-local reader.
 * Flat `withTeams` is unchanged and must not wrap the same team type.
 */
export function resolveTeamLineage(
	input: Parameters<typeof resolveGroupLineage>[0],
): Promise<GroupLineageResolution> {
	return resolveGroupLineage(input);
}

/**
 * Nested-team identity wrapper. Effective groups replace the flat team list for this team type.
 * A failed resolution is unavailable, not an ordinary eligibility denial. Invitation acceptance
 * uses the groups and lineage fact already on the principal.
 */
export function withTeamLineage(
	identity: TenantIdentityAdapter,
	source: TeamLineageSource,
): TenantIdentityAdapter {
	const teamType = source.teamType;
	const workspaceResourceType = source.workspaceResourceType ?? "workspace";
	if (
		!validOpaqueId(teamType) ||
		!validOpaqueId(source.profileId) ||
		!validOpaqueId(workspaceResourceType)
	)
		throw new TypeError("team lineage profile requires bounded identifiers");
	if (
		source.identityStability !== "registry_incarnation" &&
		source.identityStability !== "ids_never_reused"
	)
		throw new TypeError("identity stability must be an explicit declaration");
	async function resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal> {
		if (input.subject.type === teamType) {
			const team = Object.freeze({ type: input.subject.type, id: input.subject.id });
			const exists =
				validOpaqueId(team.id) && (await source.teamExists({ tenantId: input.tenantId, team }));
			return Object.freeze({
				eligible: exists === true,
				subject: team,
				tenantScope: Object.freeze({ type: workspaceResourceType, id: input.tenantId }),
				assignments: Object.freeze([]),
				group: true,
			});
		}
		const base = await identity.resolvePrincipal(input);
		if (base.group === true) return base;
		if (base.eligible !== true) return base;
		if ((base.groups ?? []).some((group) => group.type === teamType))
			throw new TypeError(
				"withTeamLineage cannot combine with a flat team wrapper for the same team type",
			);
		// 256 raw projected assignments remain the bound, checked before lineage expansion.
		// An eligible profile over that bound is an incomplete budget.
		if (base.assignments.length > MAX_BINDING_ASSIGNMENTS)
			throw new HierarchyUnavailableError("budget_exhausted");
		// The lineage fact is subject-scoped. It must not be what satisfies the base adapter's
		// own assignment fence, so the guard runs on the base facts first.
		if (
			base.assignments.length > 0 &&
			!(base.authorizationFacts ?? []).some((fact) => fact.group === undefined)
		)
			return Object.freeze({ ...base, eligible: false });
		const resolution = await source.resolve({ tenantId: input.tenantId, subject: base.subject });
		if (!resolution.ok)
			throw new HierarchyUnavailableError(lineageUnavailableReason(resolution.cause));
		const groups = lineageGroupPrincipals(resolution);
		const prior = (base.groups ?? []).filter((group) => group.type !== teamType);
		const merged = [
			...prior,
			...groups.filter((group) => !prior.some((existing) => sameRef(existing, group))),
		].sort(compareRefs);
		// Prior groups and nested groups share one 64-principal budget. Overflow refuses
		// the whole resolution.
		if (merged.length > MAX_TEAMS_PER_SUBJECT) throw new HierarchyUnavailableError("principal_cap");
		const graphToken = await source.readGraphToken({ tenantId: input.tenantId });
		const facts = factsForLineage({
			tenantId: input.tenantId,
			subject: base.subject,
			profileId: source.profileId,
			groupType: teamType,
			graphToken,
			resolution,
		});
		return Object.freeze({
			...base,
			authorizationFacts: Object.freeze([...(base.authorizationFacts ?? []), ...facts]),
			...(merged.length === 0 ? {} : { groups: Object.freeze(merged) }),
		});
	}
	async function matchesInvitationRecipient(input: {
		readonly tenantId: string;
		readonly principal: TenantPrincipal;
		readonly recipient: InvitationRecipient;
	}): Promise<boolean> {
		const { principal, recipient } = input;
		if (recipient.type !== "subject" || recipient.subject.type !== teamType)
			return identity.matchesInvitationRecipient(input);
		if (principal.group === true || principal.eligible !== true) return false;
		const self = Object.freeze({ type: "subject" as const, subject: principal.subject });
		if (!(await identity.matchesInvitationRecipient({ ...input, recipient: self }))) return false;
		const member = (principal.groups ?? []).some((group) => sameRef(group, recipient.subject));
		if (!member) return false;
		const fact = (principal.authorizationFacts ?? []).find(
			(candidate) =>
				candidate.type === GROUP_LINEAGE_FACT_TYPE &&
				candidate.group === undefined &&
				candidate.values.profileId === source.profileId &&
				candidate.values.groupType === teamType,
		);
		const direct = fact?.values.direct;
		if (typeof direct !== "string") throw new HierarchyUnavailableError("lineage_invalid");
		try {
			const ids = JSON.parse(direct) as unknown;
			if (
				!Array.isArray(ids) ||
				ids.some((id) => typeof id !== "string") ||
				encodeDirectTeamIds(ids as string[]) !== direct
			)
				throw new HierarchyUnavailableError("lineage_invalid");
		} catch (error) {
			if (error instanceof HierarchyUnavailableError) throw error;
			throw new HierarchyUnavailableError("lineage_invalid");
		}
		return true;
	}
	return Object.freeze({ resolvePrincipal, matchesInvitationRecipient });
}
