import { canonicalValueJson, type ResourceRef, type RolebookPolicy } from "@rolebook/core";
import { actionPermission, evaluate } from "./access.js";
import {
	DELEGATION_LIMITS,
	delegatePartyOutcome,
	subjectPartyOutcome,
} from "./delegated-authority-types.js";
import { identityAssignmentEnds, instantEnd } from "./delegation.js";
import { proveBootstrapRow } from "./hierarchy-bootstrap.js";
import {
	type CommandLocalProjectionIssuer,
	validateProtocol1IssuerFacts,
} from "./hierarchy-command-issuer.js";
import {
	decideBootstrapAction,
	defineHierarchyCommands,
	HIERARCHY_BOOTSTRAP_ACTIONS,
	type HierarchyBootstrapAction,
	type HierarchyBootstrapRow,
	type HierarchyCommand,
	type HierarchyCommands,
	type HierarchyCommandsInput,
	planHierarchyCommandChecks,
} from "./hierarchy-commands.js";
import {
	applyHierarchyStructure,
	type HierarchyAdmissionRow,
	type HierarchyBootstrapAuthority,
	type HierarchyStoreSession,
	type HierarchyStructureAuthorizationInput,
	type HierarchyStructureCommand,
	type HierarchyStructureResult,
} from "./hierarchy-engine.js";
import {
	type ActorAuthorityEvidence,
	MAX_PROOF_ASSIGNMENTS,
	moveProof,
} from "./hierarchy-inheritance.js";
import {
	type QualifiedTenantPolicyIdentity,
	sameTenantPolicyIdentity,
} from "./hierarchy-policy-identity.js";
import { runtimeTenantIdentity } from "./hierarchy-reads.js";
import {
	type HierarchyReadRuntime,
	hierarchyReadRuntime,
	inheritedEvidence,
	type LocalIdentityResolution,
} from "./hierarchy-runtime.js";
import { establishInheritedReadPoint } from "./hierarchy-snapshot.js";
import {
	DelegationUnavailableError,
	type HierarchyCommandRefusal,
	type HierarchyRef,
	type HierarchyTypeGraph,
	HierarchyUnavailableError,
	type HierarchyUnavailableReason,
	hierarchyTypeGraph,
} from "./hierarchy-structure.js";
/**
 * The configured hierarchy command (R6 §2 "Hierarchy create/move/delete/resource initialize" row,
 * §3 stable bootstrap authority, §4 command authorization), backend-neutral, per
 * `hierarchy-command-api-v3.md` (final pins). ONE registered checked transaction supplied by a
 * held first-party SQL facade (PostgreSQL SERIALIZABLE, SQLite BEGIN IMMEDIATE):
 *
 *   B S → A X → H X → walks (recorded) → R (sorted; presence/freshness/conflict recorded; ALWAYS
 *   the bootstrap row S) → G S, T S (policy, receipt, command map, registry families) → E, I S
 *   (identity; ineligible recorded) → bootstrap validation → ineligible ⇒ denied → move DS
 *   evidence → delete replay → missing ⇒ denied → decision-state reads → P S → pure decisions →
 *   conflict ⇒ conflict → structural ⇒ refused → effects → engine links → fences → seal
 *
 * Every allow is a real Core decision on the first-party adapter's inherited snapshot read ON THIS
 * transaction, or `decideBootstrapAction` from the complete local identity only, plus the R6 §4
 * move proof. Every outcome but `applied` throws `HierarchyCommandOutcome` INSIDE the transaction
 * (H revision, P rows, links, heights and application effects roll back); facades map it after.
 *
 * Protocol-1 graph hold: no Gg lock and no `graph="absent"`; graph-derived identity refuses.
 */
import { inheritanceBindingOf } from "./inheritance-binding.js";
import { sha256Json } from "./named-query-registry.js";
import type { TransactionRuntimeBuild } from "./transaction-runtime-registry.js";
import type { SharingAccessSnapshot, TenantPrincipal } from "./types.js";

/** The value a command answers; everything but `applied` was rolled back. */
export type HierarchyCommandResult =
	| { readonly status: "applied"; readonly linkRevision: string }
	| { readonly status: "denied" }
	| {
			readonly status: "refused";
			readonly refusal: Exclude<HierarchyCommandRefusal, "hierarchy_not_found">;
	  }
	/** Expected version/sharing revision, reused key or uninitialized later generation. */
	| { readonly status: "conflict" }
	/** A delete replay of this actor's already applied lifecycle record. */
	| { readonly status: "already_applied" };

/**
 * Rollback sentinel: thrown inside the command transaction for every non-`applied` outcome (and for
 * a structural `corrupt` walk, which the facade confirms in a separate transaction).
 */
export class HierarchyCommandOutcome extends Error {
	constructor(
		readonly result:
			| Exclude<HierarchyCommandResult, { status: "applied" }>
			| Extract<HierarchyStructureResult, { status: "corrupt" }>,
	) {
		super("Hierarchy command rolled back");
		this.name = "HierarchyCommandOutcome";
	}
}

/** One physical Sharing family (registry row ⇔ bound adapter), compared one-to-one. */
export interface HierarchyCommandFamily {
	readonly sharingTablePrefix: string;
	readonly resourceType: string;
	readonly descriptorBinding: string;
}

/** Raw stored actor-principal membership found by the DS evidence scan (live at the instant). */
export interface ActorMembershipRow {
	readonly type: string;
	readonly scope: HierarchyRef;
	readonly subject: ResourceRef;
	readonly role: string;
	/** Exact ISO instant at which the row expires (relied by the seal). */
	readonly expiresAt?: string;
}

export interface CommandExpectation {
	readonly resourceVersion: string;
	readonly sharingRevision: string;
}

/** The I/O of one command transaction; every method runs on that same registered transaction. */
export interface HierarchyCommandBackend {
	readonly session: HierarchyStoreSession;
	readonly controlProfileId: string;
	/** The registered first-party local projection issuer (protocol-1 capability). */
	readonly issuer: CommandLocalProjectionIssuer;
	/** R X: lock a required application row; false when absent (recorded, not returned). */
	lockResource(tenantId: string, ref: HierarchyRef): Promise<boolean>;
	/** R X at the issued versions; an uninitialized later generation is a conflict. */
	lockExpected(
		tenantId: string,
		ref: HierarchyRef,
		expected: CommandExpectation,
	): Promise<"ok" | "not_found" | "conflict">;
	/** R: no application row and no live Sharing row of the key, on THIS transaction. */
	probeFresh(tenantId: string, ref: HierarchyRef): Promise<boolean>;
	/** The bound first-party bootstrap integrity provider's digest/type (supplement §1). */
	readonly bootstrap: { readonly descriptorDigest: string; readonly resourceType: string };
	/** R S: the persisted bootstrap row (provider `lockAndRead`), independent of H/memberships. */
	readBootstrapRow(
		tenantId: string,
		authority: HierarchyBootstrapAuthority,
	): Promise<HierarchyBootstrapRow | undefined>;
	/** G S, T S: the qualified identity (locking provider: header, catalog, descriptor entries). */
	readPolicyIdentity(tenantId: string): Promise<QualifiedTenantPolicyIdentity>;
	/**
	 * C0-3: the same qualified identity through the lock-free SNAPSHOT provider (no G/T lock), for
	 * the pre-walk and confirmation current-policy proof that runs before R.
	 */
	readPolicyIdentitySnapshot(tenantId: string): Promise<QualifiedTenantPolicyIdentity>;
	/** The tenant runtime built from the policy state stored at this transaction. */
	buildRuntime(tenantId: string, evaluatedAt: string): Promise<TransactionRuntimeBuild>;
	/** The profile registry families on this transaction (or malformed). */
	listRegisteredFamilies(): Promise<readonly HierarchyCommandFamily[] | "malformed">;
	/** The single command instant (ISO 8601 UTC, ms): evaluation and seal-lifetime anchor. */
	readInstant(): Promise<string>;
	/** I: the configured complete local projection, captured (`undefined`: valid ineligible). */
	resolveIdentity(
		tenantId: string,
		actor: ResourceRef,
		evaluatedAt: string,
	): Promise<LocalIdentityResolution | undefined>;
	/** E + I S: the SAME projection's eligibility lock (with owner candidates) and fact fence. */
	fenceIdentities(
		tenantId: string,
		principals: readonly TenantPrincipal[],
		ownerCandidates: readonly ResourceRef[],
	): Promise<boolean>;
	/** The inherited decision state of `ref` (its first-party adapter's read on this transaction). */
	readDecisionState(
		tenantId: string,
		ref: HierarchyRef,
		actor: ResourceRef,
		hierarchy: HierarchyReadRuntime,
		evaluatedAt: string,
	): Promise<SharingAccessSnapshot | undefined>;
	/**
	 * DS-5.3/5.4 over every registered family (persisted schema): live rows of the exact principal
	 * pairs, at most `limit` rows in total; one direct-actor owner probe per family.
	 */
	readActorRows(input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly principals: readonly ResourceRef[];
		readonly families: readonly HierarchyCommandFamily[];
		readonly evaluatedAt: string;
		readonly limit: number;
	}): Promise<{
		readonly complete?: boolean;
		readonly memberships: readonly ActorMembershipRow[];
		readonly ownedTypes: readonly string[];
	}>;
	/** P S: ensure and share-lock the principal generation rows (sorted by the backend). */
	lockPrincipalGenerations(tenantId: string, principals: readonly ResourceRef[]): Promise<void>;
	/** Common protected-authority seal on the advancing clock; throws ConsistencyUnavailableError. */
	seal(expiries: readonly string[]): Promise<void>;
}

export interface HierarchyCommandEffectContext {
	readonly principal: TenantPrincipal;
	readonly evaluatedAt: string;
	/** The complete local resolution the command decided with (its revisions and expiries). */
	readonly identity: LocalIdentityResolution;
}

type HierarchyCommandDelegation = (
	| { readonly targetAction: string }
	| { readonly targetPermission: string }
) & {
	readonly delegates: readonly ResourceRef[];
	readonly lockChain: (input: {
		readonly policy: RolebookPolicy;
		readonly checks: ReturnType<typeof planHierarchyCommandChecks>;
		readonly position: HierarchyStructureAuthorizationInput;
		readonly evaluatedAt: string;
	}) => Promise<{
		readonly chainExpiresAt: number;
		readonly context?: Readonly<Record<string, unknown>>;
	}>;
};

export interface HierarchyCommandInput {
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly command: HierarchyStructureCommand;
	/** Reads the paired journals and discovers the parties after route admission and before R.
	 * A terminal outcome ends the attempt here. The actor is the represented subject. */
	readonly beginDelegation?: () => Promise<HierarchyCommandDelegation>;
	readonly configuration: BoundHierarchyCommandConfiguration;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	/** Every family bound to this facade's first-party adapters (registry comparison). */
	readonly families: readonly HierarchyCommandFamily[];
	/** Move/delete: the versions the command was issued against. */
	readonly expected?: CommandExpectation;
	/** Delete: actor-bound durable replay lookup (read only). */
	readonly replay?: () => Promise<"new" | "already_applied" | "conflict">;
	/** Application callback + Sharing lifecycle effects, after every decision, before links. */
	readonly effects: (context: HierarchyCommandEffectContext) => Promise<void>;
	/**
	 * Runs after B/A/H X and the current-policy proof and before R (the first resource lock), on
	 * the same transaction. A protected writer's journal lookup belongs here; it may throw to end
	 * the attempt.
	 */
	readonly afterGate?: () => Promise<void>;
	/**
	 * Runs after every authorization check (command map, bootstrap, move proof) and before a
	 * conflict or structural refusal is returned, on the same transaction. A protected writer's own
	 * target decision belongs here, so an actor it denies never learns the hierarchy's shape.
	 */
	readonly decide?: (context: HierarchyCommandEffectContext) => Promise<void>;
}

const unavailable = (reason: HierarchyUnavailableReason): never => {
	throw new HierarchyUnavailableError(reason);
};

const rollback = (result: ConstructorParameters<typeof HierarchyCommandOutcome>[0]): never => {
	throw new HierarchyCommandOutcome(result);
};

function refKey(ref: HierarchyRef): string {
	return JSON.stringify([ref.type, ref.id]);
}

function compareKeys(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function familyKey(family: HierarchyCommandFamily): string {
	return JSON.stringify([family.sharingTablePrefix, family.resourceType, family.descriptorBinding]);
}

/** One-to-one equality of registry and bound adapter families. */
function sameFamilies(
	registered: readonly HierarchyCommandFamily[],
	bound: readonly HierarchyCommandFamily[],
): boolean {
	const left = registered.map(familyKey).sort(compareKeys);
	const right = bound.map(familyKey).sort(compareKeys);
	return (
		left.length === right.length &&
		new Set(left).size === left.length &&
		left.every((key, index) => key === right[index])
	);
}

function sameGraph(types: Iterable<string>, a: HierarchyTypeGraph, b: HierarchyTypeGraph): boolean {
	for (const type of types)
		if (
			a.declared(type) !== b.declared(type) ||
			a.parentOf(type) !== b.parentOf(type) ||
			a.recursive(type) !== b.recursive(type)
		)
			return false;
	return true;
}

function ordinaryCommand(input: HierarchyStructureAuthorizationInput): HierarchyCommand {
	const command = input.command;
	switch (command.kind) {
		case "create":
			return { kind: "create", ref: command.target, parent: command.parent };
		case "delete":
			return { kind: "delete", ref: command.target, parent: input.currentParent };
		case "move":
			return { kind: "move", ref: command.target, from: input.currentParent, to: command.parent };
	}
}

function requireCurrentPolicy(input: {
	readonly admission: HierarchyAdmissionRow;
	readonly controlProfileId: string;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	readonly identity: QualifiedTenantPolicyIdentity;
	readonly build: TransactionRuntimeBuild;
	readonly evaluatedAt: string;
	readonly bootstrap: { readonly descriptorDigest: string; readonly resourceType: string };
}): void {
	const compiled = input.build.runtime.access.compiledRuntime;
	if (!compiled) return unavailable("policy_profile_mismatch");
	establishInheritedReadPoint({
		admission: input.admission,
		controlProfileId: input.controlProfileId,
		authorityEpoch: input.authorityEpoch,
		readIdentity: input.identity,
		runtimeIdentity: runtimeTenantIdentity({
			policyStoreId: compiled.policyIssuer,
			generation: compiled.activeGeneration,
			digest: compiled.activeDigest,
			tenantRolesRevision: compiled.tenantRolesRevision,
			controlProfileId: input.controlProfileId,
			catalogGeneration: input.identity.catalogGeneration,
		}),
		evaluatedAt: input.evaluatedAt,
		bootstrap: input.bootstrap,
	});
	const admission = input.admission;
	if (
		admission.configurationGeneration !== input.configurationGeneration ||
		admission.policyGeneration !== input.identity.activeGeneration ||
		admission.tenantRolesRevision !== input.identity.tenantRolesRevision ||
		admission.activeDigest !== input.identity.activeDigest ||
		admission.catalogGeneration !== input.identity.catalogGeneration
	)
		unavailable("policy_incompatible");
}

/**
 * Milliseconds of a canonical UTC instant with exactly 3 or 6 fractional digits (the millisecond
 * prefix must itself be canonical); `undefined` otherwise.
 */
export function exactExpiryMillis(value: string): number | undefined {
	const prefix = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
		? value
		: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)
			? `${value.slice(0, 23)}Z`
			: undefined;
	if (!prefix || prefix.startsWith("0000-")) return undefined;
	const at = Date.parse(prefix);
	return Number.isSafeInteger(at) && new Date(at).toISOString() === prefix ? at : undefined;
}

/**
 * DS-5.3/5.4 actor evidence from a bounded raw scan (shared by hierarchy commands and enrolled
 * membership writers): more than `budget` rows ⇒ `assignment_cap`; an unknown stored label ⇒
 * `unknown_role`; a malformed or not-strictly-live expiry ⇒ `evidence_incomplete`. Exact relied
 * expiry strings are returned for the seal.
 */
export function actorAuthorityEvidence(input: {
	readonly principal: TenantPrincipal;
	readonly hierarchy: HierarchyReadRuntime;
	readonly rows: {
		readonly memberships: readonly ActorMembershipRow[];
		readonly ownedTypes: readonly string[];
	};
	readonly budget: number;
	readonly evaluatedAt: string;
}): { readonly evidence: ActorAuthorityEvidence; readonly expiries: readonly string[] } {
	if (input.rows.memberships.length > input.budget)
		throw new DelegationUnavailableError("assignment_cap");
	const expiries: string[] = [];
	const memberships: ActorAuthorityEvidence["memberships"][number][] = [];
	for (const row of input.rows.memberships) {
		const roles = input.hierarchy.configurations(row.type)?.memberRoles;
		const policyRole = roles && Object.hasOwn(roles, row.role) ? roles[row.role] : undefined;
		if (!policyRole) throw new DelegationUnavailableError("unknown_role");
		if (row.expiresAt !== undefined) {
			// Exact relied expiry (3 or 6 fractional digits). The millisecond prefix is only a
			// conservative gate: a row live at SQL precision but within the read point's millisecond
			// cannot be judged at millisecond precision ⇒ unavailable.
			const at = exactExpiryMillis(row.expiresAt);
			if (at === undefined || !(at > Date.parse(input.evaluatedAt)))
				throw new DelegationUnavailableError("evidence_incomplete");
			// The ORIGINAL exact string reaches the seal (real timestamptz comparison).
			expiries.push(row.expiresAt);
		}
		memberships.push({
			scope: row.scope,
			subject: row.subject,
			policyRole,
			...(row.expiresAt !== undefined && { expiresAt: instantEnd(row.expiresAt) }),
		});
	}
	const principal = input.principal;
	return {
		evidence: {
			principals: [principal.subject, ...(principal.groups ?? [])],
			identityAssignments: principal.assignments,
			identityEnds: identityAssignmentEnds(principal),
			memberships,
			ownedTypes: input.rows.ownedTypes,
			complete: true,
		},
		expiries,
	};
}

/** The full binding two resolutions must share exactly. */
function identityWitness(
	principal: TenantPrincipal,
	revisions: readonly { readonly domain: string }[],
	expiryDependencies: readonly string[],
): string {
	return canonicalValueJson({
		principal,
		revisions: revisions.filter(
			(revision) =>
				revision.domain === "identityProjection" || revision.domain === "groupMembership",
		),
		expiryDependencies: [...expiryDependencies].sort(compareKeys),
	});
}

/**
 * The current-policy proof shared by the pre-walk check, the authorization hook and quarantine
 * confirmation: admission receipt/configuration/runtime against `identity`, then the facade's
 * construction graph, command map and members resolution against the compiled runtime.
 */
async function currentCommandPolicy(
	backend: HierarchyCommandBackend,
	input: Pick<
		HierarchyCommandInput,
		"tenantId" | "configuration" | "authorityEpoch" | "configurationGeneration"
	>,
	admission: HierarchyAdmissionRow,
	identity: QualifiedTenantPolicyIdentity,
) {
	const configuration = input.configuration;
	const evaluatedAt = await backend.readInstant();
	const build = await backend.buildRuntime(input.tenantId, evaluatedAt);
	requireCurrentPolicy({
		admission,
		controlProfileId: backend.controlProfileId,
		authorityEpoch: input.authorityEpoch,
		configurationGeneration: input.configurationGeneration,
		identity,
		build,
		evaluatedAt,
		bootstrap: backend.bootstrap,
	});
	const access = build.runtime.access;
	const hierarchy = hierarchyReadRuntime(access);
	if (!hierarchy) return unavailable("policy_profile_mismatch");
	if (
		!sameGraph(
			[...Object.keys(access.policy.resources), ...configuration.types],
			hierarchy.graph,
			configuration.graph,
		) ||
		Object.hasOwn(access.resources, configuration.commands.bootstrap.type)
	)
		unavailable("policy_incompatible");
	let commands: HierarchyCommands;
	try {
		commands = defineHierarchyCommands(access.policy, hierarchy.graph, configuration.commands);
	} catch {
		return unavailable("policy_incompatible");
	}
	const membersOf = (type: string) =>
		Object.hasOwn(access.resources, type) ? access.resources[type]?.management.members : undefined;
	// The receipt-bound members resolution must equal the runtime's byte for byte.
	for (const type of configuration.types)
		if (membersOf(type) !== configuration.members[type]) unavailable("policy_incompatible");
	if (admission.bootstrap.type !== commands.bootstrap.type) unavailable("policy_incompatible");
	return { evaluatedAt, build, access, hierarchy, commands, membersOf };
}

/**
 * C0-3: the separate R6 §7 confirmation transaction repeats the facade's current-policy and graph
 * proof (lock-free snapshot provider) after B/A/H X and before it walks or changes lifecycle, so a
 * stale facade can never commit quarantine. Pass the result as `confirmHierarchyQuarantine`'s
 * `beforeWalk`.
 */
export function hierarchyCommandConfirmationCheck(
	backend: HierarchyCommandBackend,
	input: Pick<
		HierarchyCommandInput,
		"tenantId" | "configuration" | "authorityEpoch" | "configurationGeneration"
	>,
): (admission: HierarchyAdmissionRow) => Promise<void> {
	return async (admission) => {
		if (!boundConfigurations.has(input.configuration)) unavailable("policy_incompatible");
		await currentCommandPolicy(
			backend,
			input,
			admission,
			await backend.readPolicyIdentitySnapshot(input.tenantId),
		);
	};
}

/** One configured, authenticated structure command; returns only when `applied` (else throws). */
export async function runHierarchyCommand(
	backend: HierarchyCommandBackend,
	input: HierarchyCommandInput,
): Promise<Extract<HierarchyCommandResult, { status: "applied" }>> {
	const { tenantId, actor } = input;
	const configuration = input.configuration;
	if (!boundConfigurations.has(configuration)) unavailable("policy_incompatible");
	if (!input.configurationGeneration.endsWith(`#cmd-${configuration.digest}`))
		unavailable("policy_incompatible");
	let sealed:
		| {
				readonly identity: QualifiedTenantPolicyIdentity;
				readonly principal: TenantPrincipal;
				readonly expiries: readonly string[];
				readonly ownerCandidates: readonly ResourceRef[];
				readonly delegates: readonly LocalIdentityResolution[];
		  }
		| undefined;
	let delegation: HierarchyCommandDelegation | undefined;
	let checkMovedTarget: (() => Promise<void>) | undefined;
	const result = await applyHierarchyStructure(
		backend.session,
		configuration.graph,
		tenantId,
		{ authorityEpoch: input.authorityEpoch, states: ["active"] },
		input.command,
		{
			// C0-3: after B/A/H X and BEFORE the H advance or any structural walk, the facade's
			// construction graph/configuration must equal the CURRENT qualified policy, receipt and
			// runtime (lock-free snapshot provider: no G/T lock before R, R6 order kept). A stale
			// facade is `policy_incompatible` and can never label a chain corrupt.
			async beforeWalk(admission) {
				await currentCommandPolicy(
					backend,
					input,
					admission,
					await backend.readPolicyIdentitySnapshot(tenantId),
				);
				await input.afterGate?.();
				if (input.beginDelegation) {
					delegation = await input.beginDelegation();
					if (!delegation) return unavailable("identity_unavailable");
				}
			},
			async authorize(position) {
				const { admission } = position;
				const ordinary = ordinaryCommand(position);
				const create = input.command.kind === "create";
				let missing = position.plan === "hierarchy_not_found";
				let conflict = false;
				let structural: Exclude<HierarchyCommandRefusal, "hierarchy_not_found"> | undefined =
					position.plan === "ok" || position.plan === "hierarchy_not_found"
						? undefined
						: position.plan;
				// 2. R (canonical order): required rows, freshness, issued versions; ALWAYS bootstrap.
				const bootstrapRef = { type: admission.bootstrap.type, id: admission.bootstrap.id };
				const keys = new Map<
					string,
					{ ref: HierarchyRef; role: "target" | "parent" | "bootstrap" }
				>();
				keys.set(refKey(input.command.target), { ref: input.command.target, role: "target" });
				for (const parent of [
					position.currentParent,
					input.command.kind === "delete" ? null : input.command.parent,
				])
					if (parent && !keys.has(refKey(parent)))
						keys.set(refKey(parent), { ref: parent, role: "parent" });
				if (keys.has(refKey(bootstrapRef))) unavailable("corrupt");
				keys.set(refKey(bootstrapRef), { ref: bootstrapRef, role: "bootstrap" });
				let bootstrapRow: HierarchyBootstrapRow | undefined;
				for (const [, key] of [...keys.entries()].sort(([a], [b]) => compareKeys(a, b))) {
					if (key.role === "bootstrap")
						bootstrapRow = await backend.readBootstrapRow(tenantId, admission.bootstrap);
					else if (key.role === "target" && create) {
						// Expected ABSENCE: freshness violation is a structural refusal, not a miss.
						if (!(await backend.probeFresh(tenantId, key.ref))) structural ??= "hierarchy_exists";
					} else if (key.role === "target" && input.expected) {
						const locked = await backend.lockExpected(tenantId, key.ref, input.expected);
						if (locked === "not_found") missing = true;
						else if (locked === "conflict") conflict = true;
					} else if (!(await backend.lockResource(tenantId, key.ref))) missing = true;
				}
				// 3. G S, T S: policy/receipt/runtime, command map, registry families (the LOCKING read,
				// after R; the pre-walk check below used the lock-free snapshot provider).
				const identity = await backend.readPolicyIdentity(tenantId);
				const { evaluatedAt, access, hierarchy, commands, membersOf } = await currentCommandPolicy(
					backend,
					input,
					admission,
					identity,
				);
				const commandChecks = planHierarchyCommandChecks(commands, ordinary, membersOf);
				const targetCheck = delegation && {
					kind: "resource" as const,
					at: input.command.target,
					permission:
						"targetPermission" in delegation
							? delegation.targetPermission
							: (actionPermission(
									access.resources[input.command.target.type],
									delegation.targetAction,
								) ?? ""),
				};
				if (
					targetCheck &&
					(!targetCheck.permission.startsWith(`${targetCheck.at.type}:`) ||
						!access.policy.resources[targetCheck.at.type]?.actions.includes(
							targetCheck.permission.slice(targetCheck.at.type.length + 1),
						))
				)
					return unavailable("policy_incompatible");
				const checks = targetCheck ? [targetCheck, ...commandChecks] : commandChecks;
				const registered = await backend.listRegisteredFamilies();
				if (registered === "malformed" || !sameFamilies(registered, input.families))
					throw new DelegationUnavailableError("evidence_incomplete");
				// 4. E, I S: identity; a valid ineligible actor is only recorded here.
				const local = await backend.resolveIdentity(tenantId, actor, evaluatedAt);
				const ownerCandidates = create && local ? [local.principal.subject] : [];
				if (local) {
					if (delegation && refKey(local.principal.subject) !== refKey(actor))
						return unavailable("identity_unavailable");
					// Protocol-1 graph hold: ONLY facts the registered first-party issuer emits.
					validateProtocol1IssuerFacts(backend.issuer, tenantId, local.principal, local.revisions);
					if (
						!delegation &&
						!(await backend.fenceIdentities(tenantId, [local.principal], ownerCandidates))
					)
						unavailable("identity_unavailable");
				}
				// 5. Bootstrap validated on EVERY command (thrown; never a walk quarantine).
				proveBootstrapRow(admission, bootstrapRow, backend.bootstrap.descriptorDigest);
				// 6. Ineligible ⇒ denied; an eligible move's complete DS evidence comes now.
				if (!local) return rollback({ status: "denied" });
				const principal = local.principal;
				const principals = [principal.subject, ...(principal.groups ?? [])];
				const expiries: string[] = [...local.expiryDependencies];
				const delegates: LocalIdentityResolution[] = [];
				if (delegation) {
					const seen = new Set([refKey(actor)]);
					if (
						create ||
						delegation.delegates.length === 0 ||
						delegation.delegates.length > DELEGATION_LIMITS.maxChainLength
					)
						return unavailable("identity_unavailable");
					for (const delegate of delegation.delegates) {
						if (seen.has(refKey(delegate))) return unavailable("identity_unavailable");
						seen.add(refKey(delegate));
						const party = await backend.resolveIdentity(tenantId, delegate, evaluatedAt);
						if (!party) return rollback({ status: "denied" });
						if (refKey(party.principal.subject) !== refKey(delegate))
							return unavailable("identity_unavailable");
						validateProtocol1IssuerFacts(
							backend.issuer,
							tenantId,
							party.principal,
							party.revisions,
						);
						delegates.push(party);
						expiries.push(...party.expiryDependencies);
					}
					if (
						!(await backend.fenceIdentities(
							tenantId,
							[principal, ...delegates.map((party) => party.principal)],
							ownerCandidates,
						))
					)
						return unavailable("identity_unavailable");
				}
				const subtreeEvidence: ActorAuthorityEvidence[] = [];
				if (ordinary.kind === "move") {
					for (const party of [local, ...delegates]) {
						const subject = party.principal;
						const budget = MAX_PROOF_ASSIGNMENTS - subject.assignments.length;
						if (budget < 0) throw new DelegationUnavailableError("assignment_cap");
						const rows = await backend.readActorRows({
							tenantId,
							actor: subject.subject,
							principals: [subject.subject, ...(subject.groups ?? [])],
							families: input.families,
							evaluatedAt,
							limit: budget + 1,
						});
						if (delegation && rows.complete !== true)
							throw new DelegationUnavailableError("evidence_incomplete");
						const captured = actorAuthorityEvidence({
							principal: subject,
							hierarchy,
							rows,
							budget,
							evaluatedAt,
						});
						expiries.push(...captured.expiries);
						subtreeEvidence.push(captured.evidence);
					}
				}
				// 7. Delete replay (actor-bound), then recorded misses become the uniform denial.
				if (input.replay) {
					const replay = await input.replay();
					if (missing) {
						if (replay === "already_applied") return rollback({ status: "already_applied" });
						return rollback({ status: "denied" });
					}
					if (replay !== "new") conflict = true;
				}
				if (missing) return rollback({ status: "denied" });
				// 8. Decision-state reads (no locks), each the same full binding as the facade's.
				const decisionParties = [...delegates, local];
				const states: {
					check: (typeof checks)[number];
					state?: SharingAccessSnapshot;
					party: LocalIdentityResolution;
				}[] = [];
				const readPartyState = async (at: HierarchyRef, party: LocalIdentityResolution) => {
					const state = await backend.readDecisionState(
						tenantId,
						at,
						party.principal.subject,
						hierarchy,
						evaluatedAt,
					);
					if (!state) return rollback({ status: "denied" });
					const evidence = inheritedEvidence(state);
					if (
						!evidence ||
						evidence.readPoint.evaluatedAt !== evaluatedAt ||
						identityWitness(
							evidence.principal,
							evidence.metadata.revisions,
							evidence.expiryDependencies,
						) !== identityWitness(party.principal, party.revisions, party.expiryDependencies)
					)
						return unavailable("identity_unavailable");
					const until = evidence.metadata.hierarchy.validUntil;
					if (until) expiries.push(until);
					return state;
				};
				for (const check of checks) {
					if (check.kind === "bootstrap") {
						if (delegation) return rollback({ status: "denied" });
						states.push({ check, party: local });
						continue;
					}
					for (const party of decisionParties) {
						const state = await readPartyState(check.at, party);
						states.push({ check, state, party });
					}
				}
				const allPrincipals = new Map(principals.map((ref) => [refKey(ref), ref]));
				for (const { principal: delegate } of delegates)
					for (const ref of [delegate.subject, ...(delegate.groups ?? [])])
						allPrincipals.set(refKey(ref), ref);
				await backend.lockPrincipalGenerations(tenantId, [...allPrincipals.values()]);
				const locked = await delegation?.lockChain({
					policy: access.policy,
					checks,
					position,
					evaluatedAt,
				});
				if (delegation) {
					if (
						!locked ||
						!Number.isSafeInteger(locked.chainExpiresAt) ||
						locked.chainExpiresAt <= Date.parse(evaluatedAt)
					)
						return unavailable("identity_unavailable");
					expiries.push(new Date(locked.chainExpiresAt).toISOString());
				}
				const bootstrapAllowed = (action: HierarchyBootstrapAction) =>
					decideBootstrapAction({
						authorizer: access.authorizer,
						commands,
						tenantId,
						actor,
						authority: admission.bootstrap,
						row: bootstrapRow,
						resolution: {
							principal,
							authority: "complete-local-projection",
							revisions: local.revisions,
							expiryDependencies: local.expiryDependencies,
						},
						action,
					}).allowed;
				const checkParty = (
					check: { at: HierarchyRef; permission: string },
					state: SharingAccessSnapshot | undefined,
					party: LocalIdentityResolution,
				) => {
					const resourceConfiguration = Object.hasOwn(access.resources, check.at.type)
						? access.resources[check.at.type]
						: undefined;
					if (!resourceConfiguration || !state) return unavailable("policy_incompatible");
					const decision = evaluate(
						access,
						resourceConfiguration,
						state,
						party.principal,
						check.permission,
						locked?.context ? { requestContext: locked.context } : {},
					);

					if (!delegation) {
						if (!decision?.allowed) return rollback({ status: "denied" });
						return;
					}
					const result =
						party === local
							? subjectPartyOutcome(decision?.code)
							: delegatePartyOutcome(decision?.code);
					if (result === "UNAVAILABLE") return unavailable("identity_unavailable");
					if (result === "REFUSED") return rollback({ status: "denied" });
				};
				// 10. Core ordinary checks, bootstrap checks, DS proof; then conflict, then structure.
				for (const { check, state, party } of states) {
					if (check.kind === "bootstrap") {
						if (!bootstrapAllowed(check.action)) return rollback({ status: "denied" });
						continue;
					}
					checkParty(check, state, party);
				}
				if (targetCheck && ordinary.kind === "move") {
					const destinationChain = canonicalValueJson(position.newChain);
					checkMovedTarget = async () => {
						for (const party of decisionParties) {
							const moved = await readPartyState(targetCheck.at, party);
							if (
								moved.tenantId !== tenantId ||
								moved.resourceId !== targetCheck.at.id ||
								refKey(moved.resource.ref) !== refKey(targetCheck.at) ||
								canonicalValueJson(moved.resource.ancestors) !== destinationChain
							)
								return unavailable("corrupt");
							checkParty(targetCheck, moved, party);
						}
					};
				}
				// The DS move proof runs whenever actor evidence exists (it is total over refused
				// plans), so its denial/unavailability precedes any recorded conflict or structural refusal.
				const [actorEvidence, ...delegateEvidence] = subtreeEvidence;
				if (actorEvidence) {
					const proof = moveProof({
						policy: access.policy,
						graph: hierarchy.graph,
						inheritingTypes: new Set(admission.inheritingTypes),
						moved: input.command.target,
						oldChain: position.oldChain,
						newChain: position.newChain,
						evidence: actorEvidence,
						...(delegation && { delegateEvidence }),
						ownershipRoleOf: (type) =>
							Object.hasOwn(access.resources, type)
								? access.resources[type]?.ownershipRole
								: undefined,
					});
					if (proof.result === "unavailable")
						throw new DelegationUnavailableError("evidence_incomplete");
					if (proof.result === "forbidden") return rollback({ status: "denied" });
					if (proof.requiresBootstrap && !bootstrapAllowed("rootPlacement"))
						return rollback({ status: "denied" });
				}
				if (input.decide) await input.decide({ principal, evaluatedAt, identity: local });
				if (conflict) return rollback({ status: "conflict" });
				if (structural !== undefined) return rollback({ status: "refused", refusal: structural });
				// 11. Effects (callback + lifecycle rows); the engine then writes links/heights.
				await input.effects({ principal, evaluatedAt, identity: local });
				sealed = { identity, principal, expiries, ownerCandidates, delegates };
				return "allowed";
			},
		},
	);
	if (result.status === "corrupt") return rollback(result);
	if (result.status !== "applied") {
		// Only the static edge-validity refusal (or a defensive not-found) reaches here.
		if (result.status === "refused" && result.refusal !== "hierarchy_not_found")
			return rollback({ status: "refused", refusal: result.refusal });
		return rollback({ status: "denied" });
	}
	if (!sealed) return unavailable("corrupt");
	await checkMovedTarget?.();
	// Commit fences, then the common seal on the advancing clock.
	if (!sameTenantPolicyIdentity(await backend.readPolicyIdentity(tenantId), sealed.identity))
		unavailable("policy_incompatible");
	if (
		!(await backend.fenceIdentities(
			tenantId,
			[sealed.principal, ...sealed.delegates.map((party) => party.principal)],
			sealed.ownerCandidates,
		))
	)
		unavailable("identity_unavailable");
	await backend.seal(sealed.expiries);
	return { status: "applied", linkRevision: result.linkRevision };
}

/** The validated, captured command configuration a facade is constructed with. */
export interface BoundHierarchyCommandConfiguration {
	readonly commands: HierarchyCommandsInput;
	readonly graph: HierarchyTypeGraph;
	readonly types: readonly string[];
	/** Resolved `management.members` per command type (part of the receipt preimage). */
	readonly members: Readonly<Record<string, string>>;
	/** sha256 hex of the canonical receipt preimage. */
	readonly digest: string;
}

/** The fixed matrix version of `planHierarchyCommandChecks` bound into every digest. */
export const HIERARCHY_COMMAND_MATRIX_VERSION = 1;

const boundConfigurations = new WeakSet<BoundHierarchyCommandConfiguration>();

/**
 * Construction validation: the command map against the definition policy; the bootstrap type has
 * NO Sharing configuration; every command type has a concrete declared `management.members`. The
 * digest covers `{ matrixVersion, commands, resolvedMembersByType, rootSubstitutions }`.
 */
export function bindHierarchyCommandConfiguration(
	policy: Parameters<typeof defineHierarchyCommands>[0],
	resources: Readonly<
		Record<string, { readonly management: { readonly members: string } } | undefined>
	>,
	input: HierarchyCommandsInput,
): BoundHierarchyCommandConfiguration {
	const graph = hierarchyTypeGraph(policy.resources);
	const defined = defineHierarchyCommands(policy, graph, input);
	if (Object.hasOwn(resources, defined.bootstrap.type))
		throw new TypeError("Hierarchy bootstrap type must have no Sharing configuration");
	const types = Object.keys(defined.types).sort();
	const members: Record<string, string> = {};
	for (const type of types) {
		const permission = Object.hasOwn(resources, type)
			? resources[type]?.management.members
			: undefined;
		const separator = typeof permission === "string" ? permission.indexOf(":") : -1;
		if (
			typeof permission !== "string" ||
			separator < 1 ||
			permission.includes("*") ||
			!policy.resources[permission.slice(0, separator)]?.actions.includes(
				permission.slice(separator + 1),
			)
		)
			throw new TypeError(`Hierarchy command type ${type} needs a concrete management.members`);
		members[type] = permission;
	}
	const commands: HierarchyCommandsInput = Object.freeze({
		bootstrap: defined.bootstrap,
		types: defined.types,
	});
	const frozenMembers = Object.freeze(members);
	const bound = Object.freeze({
		commands,
		graph,
		types: Object.freeze(types),
		members: frozenMembers,
		digest: sha256Json({
			matrixVersion: HIERARCHY_COMMAND_MATRIX_VERSION,
			commands: {
				...commands,
				bootstrap: {
					...commands.bootstrap,
					actions: Object.fromEntries(
						HIERARCHY_BOOTSTRAP_ACTIONS.map((name) => [name, commands.bootstrap.actions[name]]),
					),
				},
			},
			resolvedMembersByType: frozenMembers,
			rootSubstitutions: { create: "rootCreate", placement: "rootPlacement" },
			// sharing.inheritance/1: the opted-in types and their role mapping, so remapping a stored
			// label or changing the type set is a new generation that needs a new activation.
			inheritance: inheritanceBindingOf(resources).digest,
		}),
	});
	boundConfigurations.add(bound);
	return bound;
}

/** `${label}#cmd-${digest}`: the configuration generation binding this command map. */
export function hierarchyCommandConfigurationGeneration(
	label: string,
	configuration: BoundHierarchyCommandConfiguration,
): string {
	if (typeof label !== "string" || !/^[A-Za-z0-9._-]{1,48}$/.test(label))
		throw new TypeError("Invalid hierarchy configuration label");
	return `${label}#cmd-${configuration.digest}`;
}
