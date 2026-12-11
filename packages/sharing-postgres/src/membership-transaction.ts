import {
	type MembershipIntent,
	type ResourceSharing,
	type SharingMutationResult,
	type SharingResourceConfigurations,
	type TenantContext,
	validOpaqueId,
} from "@rolebook/sharing";
import * as runtime from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority, type PostgresSharingAdapter } from "./adapter.js";
import { readPostgresAuthorizationClock } from "./authorization-clock.js";
import { StoppedMutationError } from "./errors.js";
import { admitPostgresGroupGraph } from "./group-graph-fence.js";
import {
	isPostgresLocalIdentityProjection,
	type createPostgresLocalIdentityProjection,
} from "./local-identity-projection.js";
import { captureJson, protectedIntentDigest } from "./mutation-journal.js";
import { applyMutationInTransaction, sealMutationExpiries } from "./mutations.js";
import {
	DetachedPostgresTransactionError,
	isCheckedPgExecutor,
	PostgresCommitOutcomeUnknownError,
} from "./pg-executor.js";
import { getPostgresPolicyAuthority, samePostgresPolicyFence } from "./policy-store.js";
import { isPostgresJsExecutor } from "./postgres-js-executor.js";
import { readAccessInTransaction } from "./reads.js";
import {
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlValue,
	type SqlRow,
	openSerializableTransaction,
	withSerializableRetry,
} from "./sql.js";
import {
	flatWriterBarrier,
	lockResourceRow,
	readIdempotency,
	validResourceKey,
} from "./statements.js";

export interface PostgresMembershipTransaction extends Pick<ParameterizedSqlExecutor, "query"> {
	readonly context: TenantContext;
	/** Detached from the original input. Use this copy for every attempt. */
	readonly payload: unknown;
	/** Run the captured membership command exactly once. A refusal aborts the whole transaction. */
	apply(): Promise<SharingMutationResult>;
}

export interface PostgresMembershipWriter<T extends SharingResourceConfigurations> {
	execute(
		intent: MembershipIntent<T>,
		work: (transaction: PostgresMembershipTransaction) => Promise<unknown>,
	): Promise<SharingMutationResult>;
}

const conflict = Object.freeze({ ok: false, code: "CONFLICT" } as const);

class Refusal extends Error {
	constructor(readonly result: SharingMutationResult) {
		super(result.code);
	}
}

function unavailable(): never {
	throw new TypeError(
		"Membership transactions require a matching checked adapter, policy and local projection",
	);
}

// Only trusted server SQL. This deliberately narrow statement subset prevents accidental transaction
// control and multi-statement batches. It does not sandbox SQL functions or police table ownership.
const applicationStatement = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[^;]*;?\s*$/i;

async function applicationWork(
	tx: SerializablePostgresTransaction,
	context: TenantContext,
	payload: unknown,
	work: (transaction: PostgresMembershipTransaction) => Promise<unknown>,
	apply: () => Promise<SharingMutationResult>,
) {
	let active = true;
	let pending: Promise<unknown> | undefined;
	let failure: { error: unknown } | undefined;
	let outcome: SharingMutationResult | undefined;
	// A caught exception, concurrent use or unawaited operation cannot race the seal or commit.
	function step<T>(operation: () => Promise<T>): Promise<T> {
		const running = (async () => {
			if (!active) throw new DetachedPostgresTransactionError();
			if (failure) throw failure.error;
			if (pending) throw new TypeError("Await each membership transaction operation");
			return operation();
		})();
		if (!pending) pending = running;
		void running.then(
			() => {
				pending = undefined;
			},
			(error) => {
				failure ??= { error };
				if (pending === running) pending = undefined;
			},
		);
		return running;
	}
	const handle: PostgresMembershipTransaction = Object.freeze({
		context,
		payload,
		query<TRow extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
			return step(async () => {
				if (typeof sql !== "string" || !applicationStatement.test(sql))
					throw new TypeError("Expected one application DML or SELECT statement");
				return tx.query<TRow>(sql, values);
			});
		},
		apply() {
			return step(async () => {
				if (outcome) throw new TypeError("Only one membership command is allowed");
				outcome = await apply();
				if (!outcome.ok || outcome.code !== "APPLIED")
					failure = { error: new Refusal(outcome.ok ? conflict : outcome) };
				return outcome;
			});
		},
	});
	try {
		await work(handle);
	} catch (error) {
		failure ??= { error };
	} finally {
		active = false;
	}
	if (pending) {
		await Promise.allSettled([pending]);
		failure ??= { error: new TypeError("Membership transaction operations must be awaited") };
	}
	if (failure) throw failure.error;
	if (!outcome) throw new TypeError("Membership transaction requires apply()");
	return outcome;
}

/** One application effect and one membership mutation under a single combined receipt. */
export function createPostgresMembershipWriter<T extends SharingResourceConfigurations>(options: {
	readonly sharing: ResourceSharing<T>;
	readonly adapter: PostgresSharingAdapter;
	readonly projection: ReturnType<typeof createPostgresLocalIdentityProjection>;
}): PostgresMembershipWriter<T> {
	const { sharing, adapter, projection } = options;
	const db = getPostgresAdapterAuthority(adapter);
	const fixed = runtime.getStaticTransactionRuntime(sharing);
	const versioned = fixed ? undefined : runtime.getVersionedTransactionRuntime(sharing);
	const policy = versioned && getPostgresPolicyAuthority(versioned.policyStore);
	const type = db.descriptor.resourceType;
	const catalog = fixed?.access.resources ?? versioned?.definitionResources;
	if (
		(!isCheckedPgExecutor(db.sql) && !isPostgresJsExecutor(db.sql)) ||
		!isPostgresLocalIdentityProjection(projection) ||
		db.options.lockEligibleSubjects !== projection.lockEligibleSubjects ||
		db.options.revalidateAuthorizationFacts !== projection.revalidateAuthorizationFacts ||
		!catalog ||
		!Object.hasOwn(catalog, type) ||
		catalog[type]?.adapter !== adapter ||
		(policy
			? policy.executor !== db.sql || !samePostgresPolicyFence(db.options.fencePolicy, policy.fence)
			: !!db.options.fencePolicy)
	)
		unavailable();

	async function execute(
		intent: MembershipIntent<T>,
		work: (transaction: PostgresMembershipTransaction) => Promise<unknown>,
	): Promise<SharingMutationResult> {
		const context = runtime.captureTenantContext(intent.context);
		const { tenantId, actor } = context;
		const captured = runtime.captureSharingCommand(intent.command);
		if (!captured.ok) return captured;
		const { command } = captured;
		const { operation } = intent;
		if (
			runtime.malformedContext(context) ||
			!validOpaqueId(operation) ||
			command.resource.type !== type ||
			!validResourceKey(db, tenantId, command.resource.id) ||
			!(
				command.kind === "grantRole" ||
				command.kind === "changeRole" ||
				command.kind === "revokeMember" ||
				command.kind === "leave"
			)
		)
			return { ok: false, code: "NOT_FOUND_OR_DENIED" };
		const resourceId = command.resource.id;
		const payload = captureJson(intent.payload);
		const idempotencyFingerprint = `membership:v1:${protectedIntentDigest({ context, command, operation, payload })}`;
		const receipt = {
			tenantId,
			resourceId,
			idempotencyKey: command.idempotencyKey,
			idempotencyFingerprint,
		};
		const readReceipt = (tx: ParameterizedSqlExecutor) => readIdempotency(db, tx, receipt);
		async function admit(tx: SerializablePostgresTransaction) {
			await db.options.beforeMutationSnapshot?.({ executor: tx, tenantId });
			await flatWriterBarrier(db, tx, [tenantId]);
			const gate = await admitPostgresGroupGraph(db, tx, tenantId);
			if (gate.kind !== "flat") throw new runtime.HierarchyUnavailableError("lineage_invalid");
		}
		async function transactionIdentity(tx: SerializablePostgresTransaction) {
			const { evaluatedAt } = await readPostgresAuthorizationClock(tx);
			const expiries: number[] = [];
			const principal: runtime.MutationPorts["principal"] = async (_, subject, role) => {
				const local = await projection.identity.resolvePrincipalInTransaction({
					executor: tx,
					tenantId,
					subject,
				});
				// A missing projection row has no revision and can only deny access.
				if (!local.principal.eligible) return undefined;
				const resolved = runtime.captureLocalIdentity(local, tenantId, subject, evaluatedAt, role);
				if (!resolved) return undefined;
				for (const expiry of resolved.expiryDependencies) expiries.push(Date.parse(expiry));
				return resolved.principal;
			};
			return { evaluatedAt, expiries, principal };
		}
		async function attempt(tx: SerializablePostgresTransaction): Promise<SharingMutationResult> {
			await admit(tx);
			// The winner bumps this row. A concurrent duplicate either sees its receipt here or
			// gets a serialization rollback at the lock, before any application SQL.
			if (!(await lockResourceRow(db, tx, tenantId, resourceId)))
				throw new Refusal({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			const existing = await readReceipt(tx);
			if (existing.status === "conflict") throw new Refusal(conflict);
			const { evaluatedAt, expiries, principal } = await transactionIdentity(tx);
			if (existing.status === "already_applied") {
				if (!(await principal(context, actor, "actor")))
					throw new Refusal({ ok: false, code: "NOT_TENANT_MEMBER" });
				return replay(existing);
			}
			const outcome = await applicationWork(tx, context, payload, work, async () => {
				const view =
					fixed ??
					(versioned &&
						policy &&
						versioned.buildFromStoredState({
							...(await policy.readInTransaction(tx, tenantId)),
							tenantId,
							evaluatedAt,
						}).runtime);
				const config = view?.access.resources[type];
				if (!view || !config || config.adapter !== adapter) return unavailable();
				const invalid = runtime.validateMutationCommand(command, config, actor);
				if (invalid) return invalid;
				const ports: runtime.MutationPorts = {
					principal,
					readState: (scope, resource, configuration, actorPrincipal, member) =>
						runtime.readState(scope, resource, configuration, actorPrincipal, member, {
							readAccess: (input) => readAccessInTransaction(db, tx, input),
						}),
					readReplay: () => readReceipt(tx),
					preparation: {
						resolvePrincipal: (scope, subject) => principal(scope, subject, "target"),
						readInvitation: unavailable,
						matchesInvitationRecipient: unavailable,
					},
					async apply(_, request) {
						expiries.push(...(request.reliedAuthorityExpiries ?? []));
						try {
							return await applyMutationInTransaction(db, tx, request);
						} catch (error) {
							if (error instanceof StoppedMutationError) return error.result;
							throw error;
						}
					},
				};
				return (
					(await runtime.attemptMutation(
						view.execution,
						context,
						command,
						config,
						idempotencyFingerprint,
						ports,
					)) ?? conflict
				);
			});
			// The callback may have done more work since apply(). Close its handle before the last seal.
			await sealMutationExpiries(db, tx, expiries);
			return outcome;
		}
		try {
			return await withSerializableRetry(db.sql, attempt, db.options.serializableRetry);
		} catch (error) {
			if (error instanceof Refusal) return error.result;
			if (error instanceof StoppedMutationError) return conflict;
			if (!(error instanceof PostgresCommitOutcomeUnknownError)) throw error;
			// Only a positive match on a fresh checkout proves that both effects committed.
			try {
				const found = await openSerializableTransaction(db.sql, async (tx) => {
					await admit(tx);
					const stored = await readReceipt(tx);
					// Leave removes resource access. Its receipt still requires an eligible tenant
					// actor, including on this independent checkout after a lost acknowledgement.
					if (command.kind === "leave" && stored.status === "already_applied") {
						const { principal } = await transactionIdentity(tx);
						if (!(await principal(context, actor, "actor"))) throw error;
					}
					return stored;
				});
				if (found.status === "already_applied") return replay(found);
			} catch {
				/* Preserve the original unknown outcome even if reconciliation is unavailable. */
			}
			throw error;
		}
	}
	return Object.freeze({ execute });
}

function replay(found: {
	readonly sharingRevision: string;
	readonly policyVersion?: string;
}): SharingMutationResult {
	return Object.freeze({
		ok: true,
		code: "ALREADY_APPLIED",
		sharingRevision: found.sharingRevision,
		...(found.policyVersion === undefined ? {} : { policyVersion: found.policyVersion }),
	});
}
