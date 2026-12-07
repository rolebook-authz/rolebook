/**
 * Configured hierarchy commands and their authorization (R6 §3 stable bootstrap authority, §4
 * hierarchy command authorization), backend-neutral.
 *
 * - `defineHierarchyCommands` validates the configured concrete actions against the policy: every
 *   action is a declared concrete `type:action` (no wildcard), bootstrap actions are distinct and on
 *   the bootstrap type, and the bootstrap type has no parent, is not recursive, is not an ancestor
 *   type of any hierarchy type and has no command configuration of its own.
 * - `planHierarchyCommandChecks` derives the ordinary checks a command needs. They are necessary but
 *   NOT a proof of authority to expose contents; a move also needs the §4 conservative proof.
 * - `decideBootstrapAction` is the full Core decision for one configured bootstrap action on the
 *   persisted bootstrap row, from the complete transaction-local identity projection only (no
 *   memberships, no hierarchy, identity denies win), fenced by the row's version and incarnation.
 * - The command itself (checks, DS move proof, bootstrap, fences, effects) runs in
 *   `hierarchy-command-runner.ts` inside one checked transaction of a held first-party facade.
 */
import type {
	AuthorizationDecision,
	Authorizer,
	ConcretePermission,
	ResourceRef,
	RolebookPolicy,
	TrustedResource,
} from "@rolebook/core";
import { captureResolvedPrincipal } from "./access.js";
import { authorizationFactsForMutation } from "./execution.js";
import type { HierarchyBootstrapAuthority } from "./hierarchy-engine.js";
import {
	type ActorAuthorityEvidence,
	delegableScopeProof,
	type ProofResult,
} from "./hierarchy-inheritance.js";
import {
	DelegationUnavailableError,
	type HierarchyRef,
	type HierarchyTypeGraph,
	HierarchyUnavailableError,
} from "./hierarchy-structure.js";
import type { QueryPrincipalResolution } from "./named-query-types.js";

export const HIERARCHY_BOOTSTRAP_ACTIONS = Object.freeze([
	"rootCreate",
	"rootPlacement",
	"enrollment",
	"activation",
	"quarantineRelease",
	"heightRepair",
] as const);

export type HierarchyBootstrapAction = (typeof HIERARCHY_BOOTSTRAP_ACTIONS)[number];

/** Per hierarchy type: the concrete permissions checked ON a resource of that type. */
export interface HierarchyTypeCommands {
	/** Checked at the target of a delete. */
	readonly delete: string;
	/** Checked at the moved resource M. */
	readonly move: string;
	/** Checked at the parent of a create; required when the type can have children. */
	readonly createChild?: string;
	/** Checked at the new parent of a move. */
	readonly addChild?: string;
	/** Checked at the old parent of a move and the parent of a delete. */
	readonly removeChild?: string;
}

export interface HierarchyCommandsInput {
	readonly bootstrap: {
		readonly type: string;
		readonly actions: Readonly<
			Record<HierarchyBootstrapAction, string> & { adoption?: string | undefined }
		>;
	};
	readonly types: Readonly<Record<string, HierarchyTypeCommands>>;
}

export interface HierarchyCommands {
	readonly bootstrap: HierarchyCommandsInput["bootstrap"];
	readonly types: Readonly<Record<string, HierarchyTypeCommands>>;
}

/** Thrown at construction for an invalid command configuration. */
export class HierarchyConfigurationError extends TypeError {
	constructor(message: string) {
		super(`Hierarchy command configuration: ${message}`);
		this.name = "HierarchyConfigurationError";
	}
}

function concrete(
	policy: RolebookPolicy,
	permission: unknown,
	type: string,
	label: string,
): string {
	if (typeof permission !== "string") throw new HierarchyConfigurationError(`${label} is missing`);
	const separator = permission.indexOf(":");
	const permissionType = permission.slice(0, separator);
	const action = permission.slice(separator + 1);
	if (separator < 1 || permission.includes("*") || action.length === 0)
		throw new HierarchyConfigurationError(`${label} must be a concrete permission`);
	if (permissionType !== type)
		throw new HierarchyConfigurationError(`${label} must be a ${type} permission`);
	if (!policy.resources[type]?.actions.includes(action))
		throw new HierarchyConfigurationError(`${label} names an undeclared action`);
	return permission;
}

/** The parent types a resource of `type` may sit under (declared parent; itself when recursive). */
function parentTypes(graph: HierarchyTypeGraph, type: string): string[] {
	const parents: string[] = [];
	const declared = graph.parentOf(type);
	if (declared !== undefined) parents.push(declared);
	if (graph.recursive(type)) parents.push(type);
	return parents;
}

export function defineHierarchyCommands(
	policy: RolebookPolicy,
	graph: HierarchyTypeGraph,
	input: HierarchyCommandsInput,
): HierarchyCommands {
	const bootstrapType = input?.bootstrap?.type;
	if (typeof bootstrapType !== "string" || !graph.declared(bootstrapType))
		throw new HierarchyConfigurationError("bootstrap type must be a declared resource type");
	if (graph.parentOf(bootstrapType) !== undefined || graph.recursive(bootstrapType))
		throw new HierarchyConfigurationError(
			"bootstrap type must have no parent and not be recursive",
		);
	const types = Object.keys(input.types ?? {});
	if (types.length === 0) throw new HierarchyConfigurationError("no hierarchy types");
	if (types.includes(bootstrapType))
		throw new HierarchyConfigurationError("bootstrap type cannot be a hierarchy type");
	for (const type of Object.keys(policy.resources))
		if (graph.parentOf(type) === bootstrapType)
			throw new HierarchyConfigurationError("bootstrap type cannot be an ancestor type");
	const actions: Record<string, string> = Object.create(null);
	const configuredActions = input.bootstrap.actions;
	const seen = new Set<string>();
	const names =
		Object.hasOwn(configuredActions ?? {}, "adoption") && configuredActions?.adoption !== undefined
			? [...HIERARCHY_BOOTSTRAP_ACTIONS, "adoption" as const]
			: HIERARCHY_BOOTSTRAP_ACTIONS;
	for (const name of names) {
		const permission = concrete(
			policy,
			configuredActions?.[name],
			bootstrapType,
			`bootstrap.${name}`,
		);
		if (seen.has(permission))
			throw new HierarchyConfigurationError("bootstrap actions must be distinct");
		seen.add(permission);
		actions[name] = permission;
	}
	const configured: Record<string, HierarchyTypeCommands> = {};
	for (const type of types) {
		if (!graph.declared(type)) throw new HierarchyConfigurationError(`${type} is not declared`);
		const entry = input.types[type] as HierarchyTypeCommands;
		const hasChildren = Object.keys(policy.resources).some((candidate) =>
			parentTypes(graph, candidate).includes(type),
		);
		const command: Record<string, string> = {
			delete: concrete(policy, entry.delete, type, `${type}.delete`),
			move: concrete(policy, entry.move, type, `${type}.move`),
		};
		for (const key of ["createChild", "addChild", "removeChild"] as const) {
			if (entry[key] === undefined) {
				if (hasChildren) throw new HierarchyConfigurationError(`${type}.${key} is required`);
				continue;
			}
			command[key] = concrete(policy, entry[key], type, `${type}.${key}`);
		}
		configured[type] = Object.freeze(command) as unknown as HierarchyTypeCommands;
	}
	// Every command type's declared parent type is itself a command type, so a parent's
	// command matrix always resolves (never a later `policy_incompatible` existence oracle).
	for (const type of types)
		for (const parent of parentTypes(graph, type))
			if (!Object.hasOwn(configured, parent))
				throw new HierarchyConfigurationError(
					`${type}'s parent type ${parent} must also be a hierarchy command type`,
				);
	return Object.freeze({
		bootstrap: Object.freeze({
			type: bootstrapType,
			actions: Object.freeze(actions) as HierarchyCommands["bootstrap"]["actions"],
		}),
		types: Object.freeze(configured),
	});
}

export type HierarchyCommand =
	| { readonly kind: "create"; readonly ref: HierarchyRef; readonly parent: HierarchyRef | null }
	| { readonly kind: "delete"; readonly ref: HierarchyRef; readonly parent: HierarchyRef | null }
	| {
			readonly kind: "move";
			readonly ref: HierarchyRef;
			readonly from: HierarchyRef | null;
			readonly to: HierarchyRef | null;
	  };

export type HierarchyCommandCheck =
	| { readonly kind: "resource"; readonly at: HierarchyRef; readonly permission: string }
	| { readonly kind: "bootstrap"; readonly action: HierarchyBootstrapAction };

/**
 * R6 §4 closed ordinary-check matrix (action-matrix supplement): every extant boundary resource
 * also needs its Sharing `management.members` permission (`membersOf`, the existing required
 * per-type Sharing configuration — the "extra named sharing action"). A root position (null parent)
 * is governed by the bootstrap authority: creating a root needs `rootCreate`; removing from or
 * placing at the root needs `rootPlacement`, which replaces that side's resource checks only.
 * Identical checks are deduplicated; nothing substitutes one permission for another.
 */
export function planHierarchyCommandChecks(
	commands: HierarchyCommands,
	command: HierarchyCommand,
	membersOf: (type: string) => string | undefined,
): readonly HierarchyCommandCheck[] {
	const of = (type: string) => {
		const entry = commands.types[type];
		if (!entry) throw new HierarchyUnavailableError("policy_incompatible");
		return entry;
	};
	const members = (at: HierarchyRef): HierarchyCommandCheck => {
		const permission = membersOf(at.type);
		if (typeof permission !== "string" || permission.length === 0 || permission.includes("*"))
			throw new HierarchyUnavailableError("policy_incompatible");
		return { kind: "resource", at, permission };
	};
	const atParent = (
		parent: HierarchyRef | null,
		key: "createChild" | "addChild" | "removeChild",
		rootAction: HierarchyBootstrapAction,
	): readonly HierarchyCommandCheck[] => {
		if (parent === null) return [{ kind: "bootstrap", action: rootAction }];
		const permission = of(parent.type)[key];
		if (permission === undefined) throw new HierarchyUnavailableError("policy_incompatible");
		return [{ kind: "resource", at: parent, permission }, members(parent)];
	};
	let checks: HierarchyCommandCheck[];
	switch (command.kind) {
		case "create":
			of(command.ref.type);
			checks = [...atParent(command.parent, "createChild", "rootCreate")];
			break;
		case "delete":
			checks = [
				{ kind: "resource", at: command.ref, permission: of(command.ref.type).delete },
				members(command.ref),
				...atParent(command.parent, "removeChild", "rootPlacement"),
			];
			break;
		case "move":
			checks = [
				{ kind: "resource", at: command.ref, permission: of(command.ref.type).move },
				members(command.ref),
				...atParent(command.from, "removeChild", "rootPlacement"),
				...atParent(command.to, "addChild", "rootPlacement"),
			];
			break;
	}
	const seen = new Set<string>();
	return Object.freeze(
		checks.filter((check) => {
			const key = JSON.stringify(
				check.kind === "bootstrap"
					? ["bootstrap", check.action]
					: ["resource", check.at.type, check.at.id, check.permission],
			);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		}),
	);
}

/** The persisted bootstrap row, loaded at R through a managed-parent-style descriptor. */
export interface HierarchyBootstrapRow {
	readonly resource: TrustedResource;
	readonly version: string;
	readonly incarnation: string;
}

/**
 * Loads the bootstrap authority row inside the command's checked transaction, independently of
 * the inherited hierarchy and of membership/ownership tables. `undefined` when absent.
 */
export interface HierarchyBootstrapRowReader {
	readBootstrapRow(input: {
		readonly tenantId: string;
		readonly authority: HierarchyBootstrapAuthority;
	}): Promise<HierarchyBootstrapRow | undefined>;
}

/**
 * R6 §3: the full Core decision for one configured bootstrap action. Only the complete
 * transaction-local identity projection binds (`authority: complete-local-projection` with an
 * identity revision); no membership, ownership or hierarchy assignment can contribute; identity
 * denies win through Core. A missing, replaced or mismatching row is tenant-level unavailable.
 */
export function decideBootstrapAction(input: {
	readonly authorizer: Authorizer<string, ConcretePermission<string>>;
	readonly commands: HierarchyCommands;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly authority: HierarchyBootstrapAuthority;
	readonly row: HierarchyBootstrapRow | undefined;
	readonly resolution: QueryPrincipalResolution;
	readonly action: HierarchyBootstrapAction | "adoption";
}): AuthorizationDecision {
	const { authority, row } = input;
	if (
		authority.type !== input.commands.bootstrap.type ||
		row === undefined ||
		row.resource.ref.type !== authority.type ||
		row.resource.ref.id !== authority.id ||
		// No parent, no hierarchy: the bootstrap row never borrows authority from a chain.
		row.resource.ancestors.length !== 0 ||
		row.incarnation !== authority.incarnation
	)
		throw new HierarchyUnavailableError("corrupt");
	const resolution = input.resolution;
	if (
		resolution?.authority !== "complete-local-projection" ||
		!Array.isArray(resolution.revisions) ||
		!resolution.revisions.some((revision) => revision.domain === "identityProjection")
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	const principal = captureResolvedPrincipal(
		{ tenantId: input.tenantId, actor: input.actor },
		input.actor,
		resolution.principal,
	);
	if (!principal) throw new HierarchyUnavailableError("policy_incompatible");
	const facts = authorizationFactsForMutation(principal, input.tenantId, principal.groups ?? []);
	if (!facts || !facts.some((fact) => fact.group === undefined))
		throw new HierarchyUnavailableError("policy_incompatible");
	const groups = principal.groups ?? [];
	const bound = input.authorizer.bind({
		subject: principal.subject,
		...(groups.length === 0 ? {} : { principals: groups }),
		assignments: principal.assignments,
		context: Object.freeze({ tenantId: input.tenantId }),
	});
	const permission = input.commands.bootstrap.actions[input.action];
	if (permission === undefined) throw new HierarchyUnavailableError("policy_incompatible");
	return bound.check({
		permission: permission as ConcretePermission<string>,
		resource: row.resource,
	});
}

/** The actor's complete tenant-wide DS-5.3/5.4 evidence; the pending provider refuses. */
export interface ActorAuthorityEvidenceProvider {
	readActorEvidence(input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
	}): Promise<ActorAuthorityEvidence>;
}

export const PENDING_ACTOR_EVIDENCE: ActorAuthorityEvidenceProvider = Object.freeze({
	async readActorEvidence(): Promise<ActorAuthorityEvidence> {
		throw new DelegationUnavailableError("evidence_pending");
	},
});

export type HierarchyCommandAuthorization = "allowed" | "forbidden";

/** DS proof result as a closed outcome: unavailable evidence is DELEGATION_UNAVAILABLE. */
export function requireProof(result: ProofResult): HierarchyCommandAuthorization {
	if (result === "unavailable") throw new DelegationUnavailableError("evidence_incomplete");
	return result === "ok" ? "allowed" : "forbidden";
}

/**
 * DS-2 steps 2–4 for an enrolled membership writer handing out `roleName` at F: a closed outcome
 * from complete evidence (incomplete/over-cap/unknown ⇒ DELEGATION_UNAVAILABLE). Step 1, the real
 * Core management decision on the actor's inherited binding, is the writer's own check.
 */
export async function authorizeDelegableScope(input: {
	readonly policy: RolebookPolicy;
	readonly graph: HierarchyTypeGraph;
	readonly inheritingTypes: ReadonlySet<string>;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly roleName: string;
	readonly chainOfF: readonly HierarchyRef[];
	readonly ownershipRoleOf: (type: string) => string | undefined;
	readonly evidence: ActorAuthorityEvidenceProvider;
}): Promise<HierarchyCommandAuthorization> {
	const evidence = await input.evidence.readActorEvidence({
		tenantId: input.tenantId,
		actor: input.actor,
	});
	return requireProof(
		delegableScopeProof({
			policy: input.policy,
			graph: input.graph,
			inheritingTypes: input.inheritingTypes,
			roleName: input.roleName,
			chainOfF: input.chainOfF,
			evidence,
			ownershipRoleOf: input.ownershipRoleOf,
		}),
	);
}
