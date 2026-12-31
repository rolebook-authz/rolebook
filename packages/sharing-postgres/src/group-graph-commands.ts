import type { AuthorizationDecision, ResourceRef, RolebookPolicy } from "@rolebook/core";
import { PolicyUnavailableError, type PolicyStore, validOpaqueId } from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphConfirmation,
	applyGroupGraphLink,
	applyGroupGraphRelease,
	applyGroupGraphRepairBatch,
	applyGroupGraphRepairUnlink,
	applyGroupGraphUnlink,
	authorizationFactsForMutation,
	bindGroupGraphControl,
	captureLocalIdentity,
	decideGroupGraphAction,
	defineGroupGraphCommands,
	type GroupGraphApplyResult,
	type GroupGraphCommands,
	type GroupGraphControlBinding,
	type GroupGraphHeldWork,
	type GroupGraphRepairProgress,
	type GroupRegistryReader,
	getVersionedTransactionRuntime,
	type HierarchyAdmissionRow,
	HierarchyUnavailableError,
	qualifiedPolicyIssuer,
	requireTenantPolicyIdentity,
	sameCommittedAdmission,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	lockPostgresGroupGraph,
	postgresGroupGraphProfile,
	postgresGroupGraphStore,
} from "./group-graph-sql.js";
import {
	createPostgresBootstrapIntegrity,
	isPostgresBootstrapIntegrity,
	lockPostgresTenantBootstrapRow,
	type PostgresBootstrapIntegrity,
	type PostgresBootstrapRowDescriptor,
} from "./hierarchy-bootstrap.js";
import {
	hierarchyControlTables,
	type HierarchyControlProfile,
	type HierarchyControlTableNames,
} from "./hierarchy-profile.js";
import { postgresHierarchySession, postgresInheritedReadSession } from "./hierarchy-store.js";
import { postgresSealValid } from "./hierarchy-writer-support.js";
import {
	type createPostgresLocalIdentityProjection,
	isPostgresLocalIdentityProjection,
	postgresLocalProjectionIssuer,
} from "./local-identity-projection.js";
import { postgresQualifiedPolicyProvider } from "./policy-catalog.js";
import { getPostgresPolicyAuthority } from "./policy-store.js";
import { quoteIdentifier } from "./schema.js";
import {
	type ParameterizedSqlExecutor,
	type SerializableRetryOptions,
	withSerializableRetry,
} from "./sql.js";
import type { PostgresTenantCodec } from "./tenant-key-codec.js";

/**
 * Authorized nested-team command facade. The descriptor, policy and control identity come from
 * the bound bootstrap provider, the qualified policy store and the local projection. Confirmation
 * is a separate adapter-owned transaction and takes no actor.
 */

export interface PostgresGroupGraphAuthority {
	readonly actor: ResourceRef;
	readonly commands: GroupGraphCommands;
	readonly integrity: PostgresBootstrapIntegrity;
	readonly policyStore: PolicyStore;
	readonly sharing: object;
	readonly identity: ReturnType<typeof createPostgresLocalIdentityProjection>;
	registry(tx: ParameterizedSqlExecutor, tenantId: string): GroupRegistryReader;
}

export interface PostgresGroupGraphFacadeOptions {
	readonly executor: ParameterizedSqlExecutor;
	readonly tables: HierarchyControlTableNames;
	readonly tenantSqlType?: PostgresTenantCodec;
	readonly teamType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly authority: PostgresGroupGraphAuthority;
	readonly serializableRetry?: SerializableRetryOptions;
}

export type PostgresGroupGraphOutcome =
	| (GroupGraphApplyResult & { readonly progress?: GroupGraphRepairProgress })
	| { readonly status: "denied"; readonly decision: AuthorizationDecision };

const CURSOR_ORDER = "unicode_code_point" as const;

function denied(permission: string): PostgresGroupGraphOutcome {
	return {
		status: "denied",
		decision: {
			allowed: false,
			code: "NOT_GRANTED",
			reason: "The subject is not eligible for this control action.",
			permission,
		},
	};
}

function freezeCommands(commands: GroupGraphCommands): GroupGraphCommands {
	if (!Array.isArray(commands.providers))
		throw new TypeError("Graph commands must come from defineGroupGraphCommands");
	return Object.freeze({
		bootstrapType: commands.bootstrapType,
		actions: Object.freeze({ ...commands.actions }),
		controlBindingId: commands.controlBindingId,
		normalBindingId: commands.normalBindingId,
		providers: Object.freeze(
			commands.providers.map((provider) =>
				Object.freeze({
					id: provider.id,
					graphIndependent: provider.graphIndependent,
					factPaths: Object.freeze([...provider.factPaths]),
					factTypes: Object.freeze([...provider.factTypes]),
				}),
			),
		),
	});
}

function policyStoreConfig(store: PolicyStore): {
	readonly schema: string;
	readonly tablePrefix: string;
} {
	const issuer = qualifiedPolicyIssuer(store);
	if (issuer === undefined) throw new HierarchyUnavailableError("policy_profile_mismatch");
	const parsed = JSON.parse(issuer) as unknown;
	const schema = Array.isArray(parsed) ? parsed[0] : undefined;
	const tablePrefix = Array.isArray(parsed) ? parsed[1] : undefined;
	if (typeof schema !== "string" || typeof tablePrefix !== "string" || tablePrefix.length === 0)
		throw new HierarchyUnavailableError("policy_profile_mismatch");
	return { schema, tablePrefix };
}

export function createPostgresGroupGraphFacade(options: PostgresGroupGraphFacadeOptions) {
	const integrity = options.authority.integrity;
	if (!isPostgresBootstrapIntegrity(integrity))
		throw new TypeError("Graph facade needs the first-party PostgreSQL bootstrap provider");
	if (integrity.profileId !== options.tables.profileId)
		throw new TypeError("Graph facade profile does not match its bootstrap provider");
	const policyStore = options.authority.policyStore;
	const bridge = getVersionedTransactionRuntime(options.authority.sharing);
	const policyAuthority = getPostgresPolicyAuthority(policyStore);
	if (bridge.policyStore !== policyStore)
		throw new TypeError("Graph facade needs the sharing instance's own policy store");
	if (qualifiedPolicyIssuer(policyStore) !== integrity.policyStoreId)
		throw new TypeError("Graph facade policy store does not match its bootstrap provider");
	const identity = options.authority.identity;
	if (!isPostgresLocalIdentityProjection(identity))
		throw new TypeError("Graph facade needs the first-party local identity projection");
	const projection = postgresLocalProjectionIssuer(identity.identity);
	if (!projection)
		throw new TypeError("Graph facade needs the first-party local identity projection");
	const domain = Object.freeze({
		teamType: options.teamType,
		identityStability: options.identityStability,
		projection: Object.freeze({
			engine: projection.engine,
			factType: projection.factType,
			source: projection.source,
			groupSubjectTypes: projection.groupSubjectTypes,
		}),
	});
	const commands = freezeCommands(options.authority.commands);
	const teamType = options.teamType;
	const identityStability = options.identityStability;
	const tables = options.tables;
	const tenantSqlType = options.tenantSqlType;
	const actor = Object.freeze({
		type: options.authority.actor.type,
		id: options.authority.actor.id,
	});
	if (!validOpaqueId(actor.type) || !validOpaqueId(actor.id))
		throw new TypeError("Invalid graph control actor");
	const registryFor = options.authority.registry;
	const run = <T>(work: (tx: ParameterizedSqlExecutor) => Promise<T>) =>
		withSerializableRetry(options.executor, work, options.serializableRetry);
	const sessionFor = (tx: ParameterizedSqlExecutor) =>
		postgresHierarchySession(tx, tables, tenantSqlType);

	async function loadControl(
		tx: ParameterizedSqlExecutor,
		tenantId: string,
		action: Exclude<GroupGraphHeldWork["authorizedAction"], "confirm">,
		phase: "before" | "commit",
		graph: Awaited<ReturnType<ReturnType<typeof postgresGroupGraphStore>["readAdmission"]>>,
		admission: HierarchyAdmissionRow | undefined,
		enrollmentMark: string | null,
	): Promise<
		| {
				readonly ok: true;
				readonly binding: GroupGraphControlBinding;
				readonly expiries: readonly string[];
		  }
		| { readonly ok: false; readonly outcome: PostgresGroupGraphOutcome }
	> {
		const row = await lockPostgresTenantBootstrapRow(integrity, tx, tenantId);
		const evaluatedAt = await postgresInheritedReadSession(tx, tables, tenantSqlType).readInstant();
		const readIdentity = requireTenantPolicyIdentity(
			await postgresQualifiedPolicyProvider(
				tx,
				tables,
				policyStoreConfig(policyStore),
				"locking",
			).readTenantIdentity({ tenantId, controlProfileId: tables.profileId }),
			tables.profileId,
		);
		const stored = await policyAuthority.readInTransaction(tx, tenantId);
		let built;
		try {
			if (!stored.version) throw new PolicyUnavailableError("VERSION_INVALID");
			built = bridge.buildFromStoredState({
				tenantId,
				pointer: stored.pointer,
				version: stored.version,
				tenantRoles: stored.tenantRoles,
				evaluatedAt,
			});
		} catch (error) {
			if (error instanceof PolicyUnavailableError || error instanceof TypeError)
				throw new HierarchyUnavailableError("policy_incompatible", { cause: error });
			throw error;
		}
		const compiled = built.runtime.access.compiledRuntime;
		if (!compiled || compiled.policyIssuer !== readIdentity.policyStoreId)
			throw new HierarchyUnavailableError("policy_profile_mismatch");
		if (
			compiled.activeGeneration !== readIdentity.activeGeneration ||
			compiled.activeDigest !== readIdentity.activeDigest ||
			compiled.tenantRolesRevision !== readIdentity.tenantRolesRevision
		)
			throw new HierarchyUnavailableError("policy_incompatible");
		const bound = bindGroupGraphControl({
			integrity,
			identity: readIdentity,
			policy: built.runtime.access.policy,
			captured: commands,
			admission,
			enrollmentMark,
			graph,
			row,
			phase,
			action,
			domain,
		});
		const raw = await identity.identity.resolveQueryPrincipalInTransaction({
			executor: tx,
			tenantId,
			subject: actor,
			evaluatedAt,
		});
		const local = captureLocalIdentity(raw, tenantId, actor, evaluatedAt);
		if (!local) return { ok: false, outcome: denied(commands.actions[action]) };
		if (
			(await identity.lockEligibleSubjects({
				executor: tx,
				tenantId,
				subjects: [actor],
			})) !== true
		)
			return { ok: false, outcome: denied(commands.actions[action]) };
		const facts = authorizationFactsForMutation(
			local.principal,
			tenantId,
			local.principal.groups ?? [],
		);
		if (!facts) throw new HierarchyUnavailableError("identity_unavailable");
		const fenced = await identity.revalidateAuthorizationFacts({ executor: tx, tenantId, facts });
		if (fenced === "conflict") throw new HierarchyUnavailableError("lifecycle_mismatch");
		if (fenced !== true) throw new HierarchyUnavailableError("identity_unavailable");
		const decision = decideGroupGraphAction({
			authorizer: built.runtime.access.authorizer,
			commands: bound.commands,
			tenantId,
			actor,
			authority: bound.authority,
			row: bound.row,
			resolution: {
				principal: local.principal,
				authority: "complete-local-projection",
				expiryDependencies: local.expiryDependencies,
				revisions: local.revisions,
			},
			action,
			groupType: teamType,
		});
		if (!decision.allowed) return { ok: false, outcome: { status: "denied", decision } };
		return { ok: true, binding: bound.binding, expiries: local.expiryDependencies };
	}

	async function prefix(
		tx: ParameterizedSqlExecutor,
		tenantId: string,
		mode: "shared" | "exclusive",
		requireActiveAdmission: boolean,
	): Promise<{
		readonly admission: HierarchyAdmissionRow | undefined;
		readonly enrollmentMark: string | null;
	}> {
		const session = sessionFor(tx);
		const barrier = await session.ensureBarrier(tenantId, mode);
		const admission = await session.readAdmission(
			tenantId,
			mode === "exclusive" ? "update" : "share",
		);
		if (admission === "malformed") throw new HierarchyUnavailableError("corrupt");
		if (admission === undefined) {
			if (barrier.enrollmentLifecycle !== null) throw new HierarchyUnavailableError("corrupt");
			return { admission: undefined, enrollmentMark: barrier.enrollmentLifecycle };
		}
		if (requireActiveAdmission && admission.state !== "active")
			throw new HierarchyUnavailableError(
				admission.state === "quarantined" ? "quarantined" : "building",
			);
		if (admission.bootstrapDescriptorDigest !== integrity.descriptorDigest)
			throw new HierarchyUnavailableError("profile_mismatch");
		return { admission, enrollmentMark: barrier.enrollmentLifecycle };
	}

	async function finish(
		tx: ParameterizedSqlExecutor,
		tenantId: string,
		action: Exclude<GroupGraphHeldWork["authorizedAction"], "confirm">,
		barrier: "shared" | "exclusive",
		effect: (
			profile: NonNullable<ReturnType<typeof postgresGroupGraphProfile>>,
			binding: GroupGraphControlBinding,
		) => Promise<PostgresGroupGraphOutcome>,
	): Promise<PostgresGroupGraphOutcome> {
		const profile = postgresGroupGraphProfile(tables, tenantId, teamType, identityStability);
		if (!profile) throw new HierarchyUnavailableError("profile_unbound");
		const admitted = await prefix(
			tx,
			tenantId,
			barrier,
			action === "link" || action === "unlink" || action === "activate",
		);
		const store = postgresGroupGraphStore(tx, tables, profile);
		const locked = await lockPostgresGroupGraph(tx, tables, profile, "update");
		if (action === "activate") {
			if (locked) throw new HierarchyUnavailableError("profile_mismatch");
		} else if (!locked) throw new HierarchyUnavailableError("profile_unbound");
		else if ((action === "link" || action === "unlink") && locked.state !== "active")
			throw new HierarchyUnavailableError("graph_quarantined");
		else if (
			(action === "repairUnlink" || action === "heightRepair" || action === "release") &&
			locked.state !== "quarantined"
		)
			throw new HierarchyUnavailableError("lifecycle_mismatch");
		const loaded = await loadControl(
			tx,
			tenantId,
			action,
			"before",
			locked,
			admitted.admission,
			admitted.enrollmentMark,
		);
		if (!loaded.ok) {
			if (action !== "activate") await store.advanceLockToken();
			return loaded.outcome;
		}
		const outcome = await effect(profile, loaded.binding);
		if (outcome.status === "unavailable") throw new HierarchyUnavailableError(outcome.reason);
		const again = await sessionFor(tx).readAdmission(
			tenantId,
			barrier === "exclusive" ? "update" : "share",
		);
		const expected =
			admitted.admission && action === "activate"
				? { ...admitted.admission, protocolFloor: Math.max(admitted.admission.protocolFloor, 2) }
				: admitted.admission;
		if (!sameCommittedAdmission(expected, again))
			throw new HierarchyUnavailableError("lifecycle_mismatch");
		const committedAdmission = again === "malformed" ? undefined : again;
		const committed = await loadControl(
			tx,
			tenantId,
			action,
			"commit",
			await store.readAdmission(),
			committedAdmission,
			admitted.enrollmentMark,
		);
		if (!committed.ok) throw new HierarchyUnavailableError("identity_unavailable");
		if (action !== "activate" && outcome.status !== "denied") await store.advanceLockToken();
		const expiries = [...loaded.expiries, ...committed.expiries];
		if (expiries.length && !(await postgresSealValid(tx, expiries, null)))
			throw new HierarchyUnavailableError("identity_unavailable");
		return outcome;
	}

	const held = (
		barrier: "shared" | "exclusive",
		action: GroupGraphHeldWork["authorizedAction"],
	): GroupGraphHeldWork => Object.freeze({ barrier, graph: "exclusive", authorizedAction: action });

	return Object.freeze({
		activate(tenantId: string) {
			return run((tx) =>
				finish(tx, tenantId, "activate", "exclusive", async (profile, binding) => {
					const admission = await sessionFor(tx).readAdmission(tenantId, "update");
					const raiseProtocolFloor =
						admission && admission !== "malformed"
							? async () => {
									await tx.query(
										`UPDATE ${quoteIdentifier(tables.admission)} SET protocol_floor = GREATEST(protocol_floor, 2) WHERE tenant_id = $1`,
										[tenantId],
									);
								}
							: undefined;
					return applyGroupGraphActivation(
						{
							store: postgresGroupGraphStore(tx, tables, profile),
							profile,
							held: held("exclusive", "activate"),
						},
						{
							bootstrapDescriptor: integrity.descriptorDigest,
							control: binding,
							...(raiseProtocolFloor ? { raiseProtocolFloor } : {}),
						},
					);
				}),
			);
		},
		link(tenantId: string, child: ResourceRef, parent: ResourceRef) {
			return run((tx) =>
				finish(tx, tenantId, "link", "shared", (profile) =>
					applyGroupGraphLink(
						{
							store: postgresGroupGraphStore(tx, tables, profile),
							profile,
							held: held("shared", "link"),
							registry: registryFor(tx, tenantId),
						},
						child,
						parent,
					),
				),
			);
		},
		unlink(tenantId: string, child: ResourceRef, parent: ResourceRef) {
			return run((tx) =>
				finish(tx, tenantId, "unlink", "shared", (profile) =>
					applyGroupGraphUnlink(
						{
							store: postgresGroupGraphStore(tx, tables, profile),
							profile,
							held: held("shared", "unlink"),
						},
						child,
						parent,
					),
				),
			);
		},
		repairUnlink(tenantId: string, child: ResourceRef, parent: ResourceRef) {
			return run((tx) =>
				finish(tx, tenantId, "repairUnlink", "shared", (profile) =>
					applyGroupGraphRepairUnlink(
						{
							store: postgresGroupGraphStore(tx, tables, profile),
							profile,
							held: held("shared", "repairUnlink"),
						},
						child,
						parent,
					),
				),
			);
		},
		repairBatch(tenantId: string, start: boolean, limit: number) {
			return run((tx) =>
				finish(tx, tenantId, "heightRepair", "shared", (profile) =>
					applyGroupGraphRepairBatch(
						{
							store: postgresGroupGraphStore(tx, tables, profile),
							profile,
							held: held("shared", "heightRepair"),
							cursorOrder: CURSOR_ORDER,
						},
						{ start, limit },
					),
				),
			);
		},
		release(tenantId: string) {
			return run((tx) =>
				finish(tx, tenantId, "release", "shared", (profile) =>
					applyGroupGraphRelease({
						store: postgresGroupGraphStore(tx, tables, profile),
						profile,
						held: held("shared", "release"),
					}),
				),
			);
		},
	});
}

/**
 * Adapter-owned state-only confirmation in a fresh transaction. No user actor. Quarantine commits
 * only when the recheck still finds structural corruption.
 */
export async function confirmPostgresGroupGraphIntegrity(
	options: {
		readonly executor: ParameterizedSqlExecutor;
		readonly tables: HierarchyControlTableNames;
		readonly tenantSqlType?: PostgresTenantCodec;
		readonly teamType: string;
		readonly identityStability: "registry_incarnation" | "ids_never_reused";
		readonly integrity: PostgresBootstrapIntegrity;
		readonly serializableRetry?: SerializableRetryOptions;
	},
	evidence: { readonly tenantId: string; readonly starts: readonly ResourceRef[] },
): Promise<GroupGraphApplyResult> {
	if (!isPostgresBootstrapIntegrity(options.integrity))
		throw new TypeError("Graph confirmation needs the first-party bootstrap provider");
	if (options.integrity.profileId !== options.tables.profileId)
		throw new HierarchyUnavailableError("profile_mismatch");
	if (!validOpaqueId(evidence.tenantId)) throw new HierarchyUnavailableError("profile_unbound");
	if (evidence.starts.length > 64) throw new HierarchyUnavailableError("budget");
	const starts = evidence.starts.map((ref) => {
		if (!validOpaqueId(ref.type) || !validOpaqueId(ref.id))
			throw new HierarchyUnavailableError("graph_corrupt");
		return Object.freeze({ type: ref.type, id: ref.id });
	});
	return withSerializableRetry(
		options.executor,
		async (tx) => {
			const session = postgresHierarchySession(tx, options.tables, options.tenantSqlType);
			const barrier = await session.ensureBarrier(evidence.tenantId, "shared");
			const admission = await session.readAdmission(evidence.tenantId, "share");
			if (admission === "malformed") throw new HierarchyUnavailableError("corrupt");
			if (admission === undefined) {
				if (barrier.enrollmentLifecycle !== null) throw new HierarchyUnavailableError("corrupt");
			} else if (admission.bootstrapDescriptorDigest !== options.integrity.descriptorDigest)
				throw new HierarchyUnavailableError("profile_mismatch");
			const profile = postgresGroupGraphProfile(
				options.tables,
				evidence.tenantId,
				options.teamType,
				options.identityStability,
			);
			if (!profile) throw new HierarchyUnavailableError("profile_unbound");
			const locked = await lockPostgresGroupGraph(tx, options.tables, profile, "update");
			if (!locked) return { status: "applied", effect: "unchanged" };
			if (locked.bootstrapDescriptor !== options.integrity.descriptorDigest)
				throw new HierarchyUnavailableError("profile_mismatch");
			return applyGroupGraphConfirmation(
				{
					store: postgresGroupGraphStore(tx, options.tables, profile),
					profile,
					held: { barrier: "shared", graph: "exclusive", authorizedAction: "confirm" },
				},
				starts,
			);
		},
		options.serializableRetry,
	);
}

/**
 * Public construction of one PostgreSQL graph facade. Callers pass the deployment policy, the six
 * concrete action permissions, and the same bootstrap descriptor the hierarchy profile uses.
 * The branded integrity provider and the control-command compilation stay inside this package.
 */
export interface PostgresGroupGraphControlOptions {
	readonly executor: ParameterizedSqlExecutor;
	readonly tenantSqlType?: PostgresTenantCodec;
	readonly teamType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly actor: ResourceRef;
	readonly policy: RolebookPolicy;
	readonly bootstrapType: string;
	readonly actions: {
		readonly activate: string;
		readonly link: string;
		readonly unlink: string;
		readonly repairUnlink: string;
		readonly heightRepair: string;
		readonly release: string;
	};
	readonly controlBindingId: string;
	readonly normalBindingId: string;
	readonly providers?: readonly {
		readonly id: string;
		readonly graphIndependent: true;
		readonly factPaths: readonly string[];
		readonly factTypes: readonly string[];
	}[];
	readonly profile: HierarchyControlProfile;
	readonly policyStore: PolicyStore;
	readonly sharing: object;
	readonly identity: ReturnType<typeof createPostgresLocalIdentityProjection>;
	readonly bootstrap: {
		readonly policyStore: { readonly schema: string; readonly tablePrefix: string };
		readonly descriptor: PostgresBootstrapRowDescriptor;
	};
	registry(tx: ParameterizedSqlExecutor, tenantId: string): GroupRegistryReader;
}

export function createPostgresGroupGraphControl(options: PostgresGroupGraphControlOptions) {
	const tables = hierarchyControlTables(options.profile);
	const integrity = createPostgresBootstrapIntegrity({
		profile: options.profile,
		policyStore: options.bootstrap.policyStore,
		descriptor: options.bootstrap.descriptor,
	});
	const commands = defineGroupGraphCommands(options.policy, {
		bootstrapType: options.bootstrapType,
		actions: options.actions,
		controlBindingId: options.controlBindingId,
		normalBindingId: options.normalBindingId,
		providers: options.providers ?? [],
	});
	const facadeOptions = {
		executor: options.executor,
		tables,
		teamType: options.teamType,
		identityStability: options.identityStability,
		authority: {
			actor: options.actor,
			commands,
			integrity,
			policyStore: options.policyStore,
			sharing: options.sharing,
			identity: options.identity,
			registry: options.registry,
		},
		...(options.tenantSqlType === undefined ? {} : { tenantSqlType: options.tenantSqlType }),
	};
	return Object.freeze({
		tables,
		integrity,
		facade: createPostgresGroupGraphFacade(facadeOptions),
	});
}
