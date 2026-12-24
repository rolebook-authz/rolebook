/**
 * Internal (no package export): the composition root of a bound tenancy kit (Phase 1C, Freeze B).
 *
 * This module and its private lifecycle implementation load membership code. It captures the bound
 * options once (`captureTenancyOptions`), plans the binding once (`captureBinding`), builds the
 * binding runtime (`createSharingBindingRuntime`), checks the private Sharing membership bridge by
 * its protocol literal and members (never a package version), mints the kit token, builds the one
 * bound identity, page identity, page reader and one fence closure per resource type, and hands
 * them to the kit factory as a sealed private arm (`buildBetterAuthSharing(..., sealBoundArm(arm))`).
 * The factory attaches every adapter and the Sharing runtime before any reference escapes, then
 * registers the kit here (`registerBoundKit`), never in the organization registry.
 *
 * Every direct tenant operation of a bound kit runs inside a kit frame (an `AsyncLocalStorage`
 * store opened by `runAdmitted` or by the checked tenant facade), and the bridge's dispatch sees
 * each invocation start: it checks the frame's tenant and actor, preflights the actor's binding at
 * the admitted generation (one statement) and records the actor's verified scope. The fence, called
 * by the backend inside its own transaction, re-verifies every positive participant: unlocked
 * through the scoped transaction for reads and replays, through one leased write verification for
 * writes and lifecycle operations, and not at all for completions, which only compare and journal.
 *
 * A configured activation marker supplies the pinned seal for this runtime.
 * Arming builds the one action journal (`createActionJournal`), the removal issuer, the reconciler
 * on Wave 2's own transaction owner with hook approval by identity for this kit's token
 * (`createMembershipReconciler` with a `ReconcilerHost`) and the first-admission writer
 * (`createMembershipAdmitter`). Every effect requires an armed kit and a native idempotency key
 * (E1); every completion journals through the one writer, every replay verifies the stored row,
 * and a reconciliation frame only verifies the reconciler's own row (E5). Initialization journals
 * nothing (E7). Public cursors bind the pinned restore epoch and the current tenant counter.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { ResourceRef } from "@rolebook/core";
import { contended } from "./contention.js";
import { kitClosedError, RolebookConfigurationError, refuse } from "./errors.js";
import {
	type BetterAuthSharingResources,
	type BoundArm,
	type BoundRelations,
	buildBetterAuthSharing,
	type CapturedStorage,
	type CreateBetterAuthSharingOptions,
	sealBoundArm,
} from "./factory.js";
import {
	type BoundIdentityEvidence,
	createBoundKitIdentity,
	type KitPageResolution,
} from "./identity.js";
import { createMembershipActivator, verifyActivation } from "./membership-activation.js";
import { type CapturedBinding, captureBinding } from "./membership-binding-config.js";
import type { BindingPgPool, BindingVerification } from "./membership-binding.js";
import { createMembershipEnroller } from "./membership-enrollment.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";
import { lifecycleTable } from "./membership-lifecycle-schema.js";
import { type Issuer, removalIssuer } from "./membership-reconciliation-intent.js";
import {
	type ActionJournal,
	createActionJournal,
	type JournalEntry,
	type JournalKind,
} from "./membership-reconciliation-journal.js";
import { Refusal } from "./membership-reconciliation-layout.js";
import {
	createMembershipAdmitter,
	createMembershipReconciler,
	type MembershipAdmitter,
	type MembershipReconciler,
} from "./membership-reconciliation.js";
import { createSharingBindingRuntime } from "./membership-runtime.js";
import { createBoundPageEligibility } from "./page-eligibility.js";
import { quote, type ResolvedBetterAuthTables } from "./tables.js";
import { decodeActivation, encodeActivation } from "./tenancy-activation.js";
import {
	type BoundKit,
	type BoundModeOf,
	type BoundOperator,
	MAX_BOUND_PARTICIPANTS,
	type ReconciliationMandate,
	type ReconciliationPhase,
	type ReconciliationSeal,
	type SessionFacts,
	type Selection,
	type TenancyOrmRunner,
} from "./tenancy-contract.js";
import {
	type AdmittedGrant,
	type BoundAdmission,
	type BoundKitHandle,
	registerBoundKit,
} from "./tenancy-kit.js";
import {
	captureLifecycleHooks,
	createMembershipLifecycle,
	type RolebookLifecycleHooks,
} from "./tenancy-lifecycle.js";
import {
	type CapturedBoundTenancy,
	type CapturedPostgresTenancy,
	captureTenancyOptions,
} from "./tenancy-options.js";
import { composeTenancyOrmKit, tenancyOrmDatabaseOf } from "./tenancy-orm.js";
import { isScopeActor, isScopeTenant } from "./tenancy-wire.js";

type Bridge = typeof import("@rolebook/sharing/internal/transaction-runtime");
type BridgeV1 = Bridge["membershipBridgeV1"];
type Fence = import("@rolebook/sharing/internal/transaction-runtime").MembershipFence;
type Plan = import("@rolebook/sharing/internal/transaction-runtime").MembershipPlan;
type Phase = import("@rolebook/sharing/internal/transaction-runtime").MembershipPhase;
type Invocation = import("@rolebook/sharing/internal/transaction-runtime").MembershipInvocation;
type Request = import("@rolebook/sharing/internal/transaction-runtime").MembershipDispatchRequest;
type Attached = import("@rolebook/sharing/internal/transaction-runtime").MembershipAttached;
type KitToken = import("@rolebook/sharing/internal/transaction-runtime").MembershipKitToken;
type BridgeErrorCode =
	import("@rolebook/sharing/internal/transaction-runtime").MembershipBridgeErrorCode;

export type { BoundKit } from "./tenancy-contract.js";

/** One statement through the fence's scoped transaction: the only SQL a seam receives. */
export type ScopedStatement = (
	sql: string,
	values: readonly string[],
) => Promise<{ readonly rows?: unknown }>;

/** The restore epoch and tenant counter a bound cursor tail carries. */
export type ScopeFacts = Readonly<{ restoreEpoch: string; tenantCounter: string }>;

/**
 * Legacy private fixtures without an activation pin use these constants. Public runtimes always
 * use the configured epoch and the tenant counter from storage.
 */
export const PRE_ARMING_SCOPE: ScopeFacts = Object.freeze({
	restoreEpoch: "pre-arming",
	tenantCounter: "0",
});

/** The one remaining plug-in point: the restore epoch / tenant counter source of cursor tails. */
export interface TenancyRuntimeSeams {
	readonly scopeFacts?: (
		binding: CapturedBinding,
	) => (run: ScopedStatement, tenantId: string) => Promise<ScopeFacts>;
}

/**
 * The version column of a kit-journaled action: replays carry no resource version and no native
 * predicate reads it, so a native row records this fixed marker. A reconciliation frame records the
 * resource version its sealed plan names, exactly as the reconciler wrote it.
 */
export const NATIVE_JOURNAL_VERSION = "rolebook:native";

/** The private capture a Wave 4 ORM track supplies for a bound ORM kit (never read from options). */
export type CapturedOrmTenancy = Readonly<{
	storage: Readonly<{ dialect: "postgres"; pool: object; authBinding: object }>;
	source: unknown;
	ownedRelations: readonly unknown[];
	addressedModelKeys?: readonly string[];
	/** The bound PostgreSQL tenancy capture the kit is built from. */
	tenancy: CapturedPostgresTenancy;
}>;

/** The kit frame of one admitted call: the grant and the kit it belongs to. */
interface KitFrame {
	readonly kit: object;
	readonly grant: AdmittedGrant;
	/** A reconciliation step's removed subject: an inactive witness at its pinned generation (E5). */
	readonly reconciliation?: Readonly<{ subject: string; generation: bigint }>;
}

/** What arming builds, once. */
interface Armed {
	readonly journal: ActionJournal;
	readonly issuer: Issuer;
	readonly reconciler: MembershipReconciler;
	readonly admitter: MembershipAdmitter;
}

/** One started invocation as the dispatch saw it. */
interface InvocationEntry {
	readonly request: Request;
	readonly frame: KitFrame | undefined;
}

const frames = new AsyncLocalStorage<KitFrame>();

const SNAPSHOT_ATTEMPTS = 10;

/**
 * Run a read-only SERIALIZABLE snapshot again, after a short jittered pause, when a concurrent
 * writer aborted it. The last attempt's error is thrown unchanged.
 */
async function retryingSnapshot<T>(read: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await read();
		} catch (error) {
			if (attempt === SNAPSHOT_ATTEMPTS || !contended("postgres", error)) throw error;
			const cap = Math.min(50, 5 * 2 ** (attempt - 1));
			await new Promise((resolve) => setTimeout(resolve, Math.random() * cap));
		}
	}
}

const DIRECT_METHODS = [
	"authorize",
	"permissions",
	"describeAccess",
	"describeAccessDetails",
	"describeInheritedAccess",
	"listAccessible",
	"listAccess",
	"listSubjectAccess",
	"auditHistory",
	"execute",
	"executeIfUnchanged",
	"explain",
	"lookupExecution",
	"previewCommand",
] as const;

/** The subject role of each journaled kind; every other kind journals its actor as the subject. */
const SUBJECT_ROLE: Readonly<Partial<Record<string, string>>> = Object.freeze({
	grantRole: "target",
	changeRole: "target",
	transferOwnership: "destination",
	issueInvitation: "recipient",
});

/**
 * D2: on a bound kit only the locked former owner transfers ownership. Compared with the
 * invocation's own actor, so a fresh write, a same-owner no-op and a replay are judged alike.
 * Sharing already refuses a third party's transfer before the bridge; this is the kit's own fence.
 */
export function thirdPartyTransfer(
	plan: Readonly<{
		operation?: string;
		participants: readonly Readonly<{ role: string; subject: Readonly<{ id: string }> }>[];
	}>,
	actor: string,
): boolean {
	if (plan.operation !== "transferOwnership") return false;
	const former = plan.participants.find((p) => p.role === "formerOwner")?.subject.id;
	return former !== undefined && former !== actor;
}

/**
 * The revision a replayed action was originally planned against. A replay plan carries the current
 * revision, not the original one; the stored row's own invariant fixes it: an evented mutation or
 * move advanced the revision by one, a same-owner no-op and a delete left it unchanged.
 */
function replayedRevision(
	kind: string,
	plan: Readonly<{ eventId?: string; resultingSharingRevision?: string }>,
): string | undefined {
	const result = plan.resultingSharingRevision;
	if (result === undefined || !/^(0|[1-9][0-9]*)$/.test(result)) return result;
	return plan.eventId === undefined || kind === "delete" ? result : String(BigInt(result) - 1n);
}

function invalid(message: string): never {
	refuse("INVALID_OPTIONS", message);
}

/** Length-framed SHA-256 of `parts`, as base64url. */
function framed(parts: readonly string[]): string {
	const hash = createHash("sha256");
	for (const part of parts) {
		const bytes = Buffer.from(part, "utf8");
		const length = Buffer.alloc(4);
		length.writeUInt32BE(bytes.length);
		hash.update(length).update(bytes);
	}
	return hash.digest("base64url");
}

/**
 * The checked membership bridge of the installed Sharing, by protocol and members. `load` is the
 * module import; an installed Sharing without the private entry fails as `INVALID_OPTIONS`.
 */
export async function loadMembershipBridge(
	load: () => Promise<unknown> = () => import("@rolebook/sharing/internal/transaction-runtime"),
): Promise<Bridge> {
	let runtime: Partial<Bridge>;
	try {
		runtime = (await load()) as Partial<Bridge>;
	} catch (cause) {
		const error = new RolebookConfigurationError(
			"INVALID_OPTIONS",
			"the installed @rolebook/sharing has no membership bridge",
		);
		(error as { cause?: unknown }).cause = cause;
		throw error;
	}
	const bridge = runtime.membershipBridgeV1 as Partial<BridgeV1> | undefined;
	const members = [
		"createKitToken",
		"attachAdapter",
		"attachSharingRuntime",
		"authorizeBoundHooks",
		"verifiedScope",
		"pinnedGeneration",
		"bindPageScope",
		"clearPageScope",
	] as const;
	if (
		!bridge ||
		typeof runtime.MembershipBridgeError !== "function" ||
		bridge.protocol !== "rolebook/sharing/membership-bridge/1" ||
		!Array.isArray(bridge.capabilities) ||
		["read", "strict-page", "replay", "writer", "bounded-hook", "lifecycle"].some(
			(capability) => !(bridge.capabilities as readonly string[]).includes(capability),
		) ||
		members.some((member) => typeof bridge[member] !== "function")
	)
		invalid("the installed @rolebook/sharing does not speak membership bridge protocol 1");
	return runtime as Bridge;
}

/** The organization-shaped options the kit factory builds a bound kit from: captured copies only. */
function factoryOptions(
	captured: CapturedBoundTenancy,
	storage: object,
): CreateBetterAuthSharingOptions<BetterAuthSharingResources> {
	const options: Record<string, unknown> = {
		storage,
		definition: { policy: captured.definition.policy, resources: captured.definition.resources },
		descriptors: captured.descriptors,
		invitationTokens: captured.invitationTokens,
		listingCursorKey: captured.listingCursorKey,
	};
	if (captured.betterAuthTables !== undefined) options.betterAuthTables = captured.betterAuthTables;
	if (captured.inspection !== undefined) options.inspection = captured.inspection;
	if (captured.maxBodyBytes !== undefined) options.maxBodyBytes = captured.maxBodyBytes;
	if (captured.onInternalError !== undefined) options.onInternalError = captured.onInternalError;
	if (captured.sharingOptions !== undefined) options.sharingOptions = captured.sharingOptions;
	return options as unknown as CreateBetterAuthSharingOptions<BetterAuthSharingResources>;
}

/**
 * Build a bound kit over the built-in storage (Kysely: a PostgreSQL pool and executor, or the raw
 * SQLite database). An organization arm is refused: this entry builds bound kits only. The kit's
 * mode literal is inferred from typed options; unknown options yield both modes.
 */
export async function buildTenancyKit<R extends BetterAuthSharingResources, const O = unknown>(
	options: O,
	seams: TenancyRuntimeSeams = {},
): Promise<BoundKit<R, BoundModeOf<O>>> {
	const captured = captureTenancyOptions(options);
	if (captured.mode === "organization")
		invalid(
			"the tenancy runtime builds bound kits only; organization kits use createBetterAuthSharing()",
		);
	return buildCapturedTenancyKit(captured, seams) as never;
}

/** Public factories pass their synchronous capture. Only internal fixtures supply test seams. */
export async function buildCapturedTenancyKit(
	captured: CapturedBoundTenancy,
	seams?: TenancyRuntimeSeams,
): Promise<BoundKit> {
	const storage =
		captured.dialect === "postgres"
			? Object.freeze({
					dialect: "postgres" as const,
					pool: captured.storage.pool,
					executor: captured.storage.executor,
				})
			: Object.freeze({
					dialect: "sqlite" as const,
					database: captured.storage.database,
					...(captured.storage.maxConnections === undefined
						? {}
						: { maxConnections: captured.storage.maxConnections }),
				});
	const connection =
		captured.dialect === "postgres" ? captured.storage.pool : captured.storage.database;
	return composeBound(captured, storage, connection, undefined, seams) as never;
}

/**
 * Build a bound kit over a registered PostgreSQL ORM binding. `capture` comes from the calling
 * Wave 4 track, never from options. The proof runs at construction and again before migration DDL,
 * never cached. SQLite ORM arms stay closed (`ADAPTER_UNSUPPORTED`, inside `composeTenancyOrmKit`).
 */
export async function buildTenancyOrmKit<R extends BetterAuthSharingResources, const O = unknown>(
	options: O,
	kind: "drizzle" | "prisma",
	capture: (options: unknown, kind: "drizzle" | "prisma") => CapturedOrmTenancy,
	seams: TenancyRuntimeSeams = {},
): Promise<BoundKit<R, BoundModeOf<O>>> {
	return composeTenancyOrmKit(
		options,
		kind,
		capture as never,
		async (raw, binding, executor, prove) => {
			const captured = raw as unknown as CapturedOrmTenancy;
			const tenancy = captured.tenancy;
			if (tenancy?.dialect !== "postgres") invalid("a bound ORM kit is PostgreSQL only");
			const storage = Object.freeze({
				dialect: "postgres" as const,
				pool: captured.storage.pool,
				executor,
			});
			const runner: TenancyOrmRunner = Object.freeze({
				kind,
				dialect: "postgres" as const,
				prove,
				assertAuthDatabase(database: unknown) {
					if (tenancyOrmDatabaseOf(database) !== binding)
						refuse(
							"DATABASE_MISMATCH",
							"Better Auth's database must be the registered ORM adapter",
						);
				},
			});
			return composeBound(tenancy, storage, captured.storage.pool, runner, seams);
		},
	) as never;
}

/** A frozen copy of the operator's pinned seal: exactly four non-empty strings, own data only. */
function captureSeal(value: unknown): ReconciliationSeal {
	const keys = ["epoch", "layout", "count", "witness"] as const;
	const proto = typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : 0;
	const own = (key: string) =>
		Object.getOwnPropertyDescriptor(value as object, key) as PropertyDescriptor | undefined;
	if (
		(proto !== Object.prototype && proto !== null) ||
		Reflect.ownKeys(value as object).length !== keys.length ||
		keys.some((key) => {
			const descriptor = own(key);
			return typeof descriptor?.value !== "string" || descriptor.value.length === 0;
		})
	)
		invalid("a reconciliation seal is exactly { epoch, layout, count, witness }");
	return Object.freeze({
		epoch: own("epoch")?.value as string,
		layout: own("layout")?.value as string,
		count: own("count")?.value as string,
		witness: own("witness")?.value as string,
	});
}

/**
 * The relations a bound kit checks beyond Sharing: the three ledger tables and, for a built-in
 * PostgreSQL kit, Better Auth's user table as its bare queries reach it and as the kit qualifies it.
 */
function boundRelations(
	binding: CapturedBinding,
	tables: ResolvedBetterAuthTables,
	builtIn: boolean,
): BoundRelations {
	const { ledger } = binding;
	const relations = [ledger.deployment, ledger.families, ledger.bindings];
	if (binding.dialect === "sqlite")
		return Object.freeze({
			user: undefined,
			ledger: Object.freeze(relations.map((relation) => relation.name)),
			shadowed: Object.freeze([tables.user, ...relations.map((relation) => relation.name)]),
		});
	const user = binding.catalog.relations.find((relation) => relation.role === "source_user");
	return Object.freeze({
		user:
			builtIn && user !== undefined
				? Object.freeze({
						bare: quote(user.name),
						qualified: `${quote(user.schema)}.${quote(user.name)}`,
					})
				: undefined,
		ledger: Object.freeze(relations.map((relation) => relation.sql)),
		shadowed: Object.freeze([]),
	});
}

/** Steps 2–9 of a bound kit's construction; nothing escapes before registration. */
async function composeBound(
	captured: CapturedBoundTenancy,
	storage: object,
	connection: unknown,
	ormRunner: TenancyOrmRunner | undefined,
	seams: TenancyRuntimeSeams | undefined,
): Promise<BoundKit> {
	// 2. The binding, planned exactly once.
	const binding = captureBinding(captured.verifier.options, captured.verifier.context);
	const seal =
		captured.activation === undefined ? undefined : decodeActivation(captured.activation);
	const hooks =
		captured.lifecycle === undefined
			? undefined
			: captureLifecycleHooks(captured.lifecycle as unknown as RolebookLifecycleHooks);
	const checkActivation = async (run: ScopedStatement) => {
		if (seams !== undefined && seal === undefined) return;
		if (!seal) return refusal("EVIDENCE_MISSING", "unarmed");
		try {
			await verifyActivation(
				binding,
				seal,
				async (sql, values) => (await run(sql, values)).rows as never,
			);
		} catch (error) {
			if (error instanceof Refusal) refusal("EVIDENCE_MISSING", "activation");
			throw error;
		}
	};
	const pinnedTenant =
		captured.mode === "single" ? (captured.tenancy.tenantId as string) : undefined;
	// 3. The binding runtime over the fence's own scoped transactions.
	const owned = new WeakMap<object, { readonly raw: ScopedStatement; healthy(): boolean }>();
	const runtime = createSharingBindingRuntime(
		binding,
		{
			live: (txHandle) => owned.get(txHandle),
		},
		seal !== undefined,
	);
	const { verifier } = runtime;
	// 4. The private bridge, by protocol literal and members.
	const sharingRuntime = await loadMembershipBridge();
	const bridge = sharingRuntime.membershipBridgeV1;
	const BridgeError = sharingRuntime.MembershipBridgeError;
	const refusal = (code: BridgeErrorCode, reason?: string): never => {
		throw new BridgeError(code, reason);
	};
	// 5. The kit token, the one identity and page identity, the page reader and the fences.
	const kitToken: KitToken = bridge.createKitToken();
	const scopeFactsOf = seams?.scopeFacts?.(binding);
	let executor:
		| { query(sql: string, values?: readonly unknown[]): Promise<{ rows: unknown[] }> }
		| undefined;
	let sharing: object | undefined;
	let armed: Armed | undefined;
	let closed = false;
	let kitRef: object | undefined;
	const invocations = new WeakMap<object, InvocationEntry>();
	const scopeFacts = async (run: ScopedStatement, tenantId: string): Promise<ScopeFacts> => {
		if (scopeFactsOf) return scopeFactsOf(run, tenantId);
		if (!seal) return PRE_ARMING_SCOPE;
		const pg = binding.dialect === "postgres";
		const { rows } = await run(
			`SELECT CAST(revision AS text) AS n FROM ${pg ? "rolebook_reconciliation" : "main"}.rblm_rec_tenant_counter WHERE tenant_id=${pg ? "$1" : "?"}`,
			[tenantId],
		);
		if (
			!Array.isArray(rows) ||
			rows.length !== 1 ||
			typeof rows[0]?.n !== "string" ||
			!/^(0|[1-9][0-9]{0,18})$/.test(rows[0].n)
		)
			return refusal("EVIDENCE_MISSING", "tenant_counter");
		return { restoreEpoch: seal.epoch, tenantCounter: rows[0].n };
	};
	const kitRun: ScopedStatement = (sql, values) =>
		(executor as NonNullable<typeof executor>).query(sql, values);
	const lifecycleEpoch = async (run: ScopedStatement, tenant: string, actor: string) => {
		const pg = binding.dialect === "postgres";
		const { rows } = await run(
			`SELECT CAST(COALESCE(MAX(epoch),0) AS text) AS n FROM ${lifecycleTable(pg)} WHERE tenant_id=${pg ? "$1" : "?"} AND subject_id=${pg ? "$2" : "?"}`,
			[tenant, actor],
		);
		if (
			!Array.isArray(rows) ||
			rows.length !== 1 ||
			typeof rows[0]?.n !== "string" ||
			!/^(0|[1-9][0-9]{0,18})$/.test(rows[0].n)
		)
			return refusal("EVIDENCE_MISSING", "lifecycle_epoch");
		return rows[0].n as string;
	};
	const checkEpoch = async (run: ScopedStatement, grant: AdmittedGrant) => {
		if (
			grant.lifecycleEpoch !== undefined &&
			grant.lifecycleEpoch !== (await lifecycleEpoch(run, grant.tenant, grant.actor))
		)
			refusal("EVIDENCE_MISSING", "lifecycle_epoch");
	};
	// One connection (one SQLite worker) owns all evidence for the decision.
	// Better Auth can need that same connection, so check the session after release.
	const snapshotRead = <T>(verify: (run: ScopedStatement) => Promise<T>): Promise<T> => {
		if (!seal) return verify(kitRun);
		const { storage } = captured;
		return storage.dialect === "postgres"
			? retryingSnapshot(() =>
					storage.executor.transaction({ isolationLevel: "serializable" }, (tx) =>
						verify((sql, values) => tx.query(sql, values)),
					),
				)
			: (
					executor as unknown as import("@rolebook/sharing-sqlite/bun-query").SqliteQueryExecutor
				).transaction({ behavior: "deferred" }, (tx) =>
					verify((sql, values) => tx.query(sql, values)),
				);
	};
	const checkSession = async (grant: AdmittedGrant) => {
		if (grant.sessionCurrent && !(await grant.sessionCurrent()))
			refusal("EVIDENCE_MISSING", "session");
	};
	/** One unlocked read of the subjects through `run`'s executor. */
	const read = (
		reader: { query(sql: string, values?: readonly unknown[]): Promise<unknown> },
		tenantId: string,
		subjects: readonly {
			readonly type: string;
			readonly id: string;
			readonly expectedGeneration?: bigint;
		}[],
	): Promise<BindingVerification> =>
		verifier.verify({
			purpose: "read",
			executor: reader as never,
			tenantId,
			subjects,
		});
	/** Rejects with `KIT_CLOSED` once the kit has been closed. */
	const requireOpen = (): void => {
		if (closed) throw kitClosedError();
	};
	/**
	 * One await of an admission: a close that landed meanwhile wins over the answer and over the
	 * failure (`KIT_CLOSED`); otherwise the failure propagates unchanged.
	 */
	const settled = async <T>(pending: Promise<T>): Promise<T> => {
		const outcome = await pending.then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
		requireOpen();
		if ("error" in outcome) throw outcome.error;
		return outcome.value;
	};
	/**
	 * A close that landed during an await fails the bound work closed: inside a fence the refusal
	 * poisons the Sharing transaction, which rolls back instead of committing.
	 */
	const assertOpen = (): void => {
		if (closed) refusal("NOT_ATTACHED", "kit closed");
	};
	/** The removal authorities of in-flight reconciliation phases, revoked by a close. */
	const activeAuthorities = new Set<ReturnType<Issuer["issue"]>>();
	/** The veto-only release check: the subject's generation is unchanged after the page. */
	const releaseCheck =
		(
			tenantId: string,
			subject: ResourceRef,
			generation: string,
			facts: ScopeFacts,
			grant: AdmittedGrant | undefined,
		) =>
		async () => {
			const verified = await snapshotRead(async (run) => {
				if (grant) await checkEpoch(run, grant);
				if (seal) {
					await checkActivation(run);
					if ((await scopeFacts(run, tenantId)).tenantCounter !== facts.tenantCounter) return false;
				}
				if (closed) return false;
				const answer = await read({ query: run }, tenantId, [
					{ type: "user", id: subject.id, expectedGeneration: BigInt(generation) },
				]);
				return answer.verified;
			});
			if (verified && grant) await checkSession(grant);
			return verified && !closed;
		};
	const mintScope = (
		tenantId: string,
		subject: ResourceRef,
		generation: string,
		facts: ScopeFacts,
	) =>
		bridge.verifiedScope(kitToken, {
			tenantId,
			subject: Object.freeze({ type: subject.type, id: subject.id }),
			deploymentId: binding.deploymentId,
			restoreEpoch: facts.restoreEpoch,
			tenantCounter: facts.tenantCounter,
			generation,
			releaseCheck: releaseCheck(tenantId, subject, generation, facts, frames.getStore()?.grant),
		});
	const identity = createBoundKitIdentity({
		verifier,
		executor: {
			query: (sql, values) => kitRun(sql, (values ?? []) as readonly string[]) as never,
		},
		deploymentId: binding.deploymentId,
		mode: captured.mode,
		...(pinnedTenant === undefined ? {} : { tenantId: pinnedTenant }),
		sourceIdentity: binding.expectedSource,
		catalogIdentity: binding.expectedCatalog,
		async onPageEvidence(answer: KitPageResolution, input, evidence: BoundIdentityEvidence) {
			// The page's scope, from the generation read inside the owning snapshot.
			const page = input.executor;
			const run: ScopedStatement = (sql, values) =>
				page.query(sql, values) as Promise<{ readonly rows?: unknown }>;
			await checkActivation(run);
			const frame = frames.getStore();
			if (frame && frame.kit === kitRef) await checkEpoch(run, frame.grant);
			const facts = await scopeFacts(run, input.tenantId);
			bridge.bindPageScope(
				answer,
				mintScope(input.tenantId, input.subject, evidence.generation.toString(), facts),
			);
		},
	});
	const pageIdentity = Object.freeze({
		source: identity.identity,
		resolver: identity.resolver,
	});
	const readEligibleSubjects = createBoundPageEligibility(verifier);
	const attachments = new Map<string, Attached>();

	/** The admitted actor's generation; every other subject is pinned by the bridge on first use. */
	const expectedFor = (entry: InvocationEntry, subject: ResourceRef) =>
		entry.frame !== undefined && subject.id === entry.frame.grant.actor
			? BigInt(entry.frame.grant.generation)
			: undefined;
	/** The scope facts each invocation's pins were recorded under. */
	const invocationFacts = new WeakMap<object, ScopeFacts>();

	const fenceFor = (resourceType: string): Fence => {
		const fence: Fence = async (scopedTransaction, invocation, phase, plan, frame) => {
			const attached = attachments.get(resourceType) as Attached;
			try {
				attached.assertCurrent(scopedTransaction, invocation, phase, frame);
				const entry = invocations.get(invocation) ?? refusal("NO_INVOCATION");
				await check(scopedTransaction, invocation, phase, plan, entry);
				assertOpen();
				attached.assertCurrent(scopedTransaction, invocation, phase, frame);
			} catch (error) {
				attached.poison(scopedTransaction, error);
				throw error;
			}
		};
		return fence;
	};

	const check = async (
		scopedTransaction: object,
		invocation: Invocation,
		phase: Phase,
		plan: Plan,
		entry: InvocationEntry,
	): Promise<void> => {
		// 0. An open kit, before any check or SQL.
		assertOpen();
		// 1. The fixed tenant, before any SQL, also for zero subjects.
		if (
			plan.tenantId !== entry.request.tenantId ||
			(pinnedTenant !== undefined && plan.tenantId !== pinnedTenant)
		)
			refusal("EVIDENCE_MISSING", "foreign_tenant");
		// Even a non-applied initialization can carry a non-user owner.
		// Verify the configured installation before interpreting participants.
		const tx = scopedTransaction as {
			query(sql: string, values: readonly unknown[]): Promise<{ readonly rows?: unknown }>;
		};
		const run: ScopedStatement = (sql, values) => tx.query(sql, values);
		await checkActivation(run);
		// 2. Participants: bounded, deduplicated by subject, users only. A reconciliation frame's
		// removed subject is an inactive witness, never positive authority (E5).
		if (plan.participants.length > MAX_BOUND_PARTICIPANTS)
			refusal("EVIDENCE_MISSING", "participant limit");
		const witness = entry.frame?.reconciliation?.subject;
		const positive = new Map<string, ResourceRef>();
		for (const participant of plan.participants) {
			// A rejected group owner cannot be a positive user witness. The read
			// still verifies the actor and never authorizes an initialization.
			if (
				phase === "read" &&
				plan.lifecycleOperation === "initialize" &&
				participant.role === "owner" &&
				participant.subject.type === "team"
			)
				continue;
			if (participant.subject.type !== "user") refusal("EVIDENCE_MISSING", "subject_kind");
			if (participant.positive && participant.subject.id !== witness)
				positive.set(participant.subject.id, participant.subject);
		}
		// 3. D2, before any effect.
		if (thirdPartyTransfer(plan, entry.request.actor.id))
			refusal("UNSUPPORTED_ROUTE", "thirdPartyTransfer");
		const subjects = [...positive.values()].map((subject) => {
			const expectedGeneration = expectedFor(entry, subject);
			return {
				type: "user" as const,
				id: subject.id,
				...(expectedGeneration === undefined ? {} : { expectedGeneration }),
			};
		});
		if (entry.frame) await checkEpoch(run, entry.frame.grant);
		const pin = async (answer: BindingVerification) => {
			if (!answer.verified) return refusal("EVIDENCE_MISSING", answer.reason);
			const facts = await scopeFacts(run, plan.tenantId);
			assertOpen();
			invocationFacts.set(invocation, facts);
			const scopes = new Map<string, ReturnType<typeof mintScope>>();
			for (const subject of answer.evidence.subjects)
				scopes.set(
					subject.id,
					mintScope(
						plan.tenantId,
						{ type: "user", id: subject.id },
						subject.generation.toString(),
						facts,
					),
				);
			return scopes;
		};
		if (phase === "read" || phase === "replay") {
			// An empty set still proves the deployment and the fixed tenant.
			const answer = await read(tx, plan.tenantId, subjects);
			assertOpen();
			const scopes = await pin(answer);
			if (phase === "read") {
				const actor = scopes.get(entry.request.actor.id);
				if (actor !== undefined) {
					bridge.clearPageScope(scopedTransaction);
					bridge.bindPageScope(scopedTransaction, actor);
				}
				return;
			}
			// A replay never becomes success or a fresh effect without its committed journal row.
			await journaled(run, plan, entry, invocation, "replay");
			assertOpen();
			return;
		}
		if (phase === "completion") {
			// No lease, no lock pass: compare already-proved evidence and journal.
			await journaled(run, plan, entry, invocation, "complete");
			assertOpen();
			return;
		}
		// write, lifecycle: one leased verification of the whole participant set.
		if (subjects.length === 0) return;
		const txHandle = Object.freeze(Object.create(null)) as object;
		const live = Object.freeze({
			raw: run,
			healthy: () => owned.get(txHandle) === live,
		});
		owned.set(txHandle, live);
		try {
			assertOpen();
			const answer = await runtime.verifySharingWrite(txHandle, {
				tenantId: plan.tenantId,
				subjects,
			});
			assertOpen();
			await pin(answer);
		} finally {
			owned.delete(txHandle);
		}
	};

	/**
	 * The journal step of a completion or replay. Initialization journals nothing (E7). A
	 * completion writes the committed row through the one writer, with the invitation link at issue
	 * and the settlement at accept or revoke; a replay and every reconciliation frame only verify
	 * the stored row (E5: the reconciler wrote and settled its own). A journal refusal is evidence
	 * missing, never success.
	 */
	const journaled = async (
		run: ScopedStatement,
		plan: Plan,
		entry: InvocationEntry,
		invocation: Invocation,
		mode: "complete" | "replay",
	): Promise<void> => {
		if (plan.lifecycleOperation === "initialize") return;
		const journal = (armed as Armed).journal;
		const statement = async (sql: string, values: readonly string[]) =>
			((await run(sql, values)).rows ?? []) as never;
		const frame = entry.frame;
		const reconciliation = frame?.reconciliation;
		const kind = (plan.lifecycleOperation ?? plan.operation) as JournalKind;
		const resource = plan.resource as ResourceRef;
		const role = (name: string) => plan.participants.find((p) => p.role === name)?.subject.id;
		const actor = entry.request.actor.id;
		const pinned = (id: string | undefined): bigint => {
			const generation =
				id === undefined
					? undefined
					: bridge.pinnedGeneration(kitToken, invocation, {
							deploymentId: binding.deploymentId,
							restoreEpoch: (invocationFacts.get(invocation) ?? PRE_ARMING_SCOPE).restoreEpoch,
							subject: { type: "user", id },
						});
			return generation === undefined ? 0n : BigInt(generation);
		};
		const subject =
			reconciliation?.subject ??
			(SUBJECT_ROLE[kind] === undefined ? actor : role(SUBJECT_ROLE[kind] as string));
		const actorGeneration =
			reconciliation === undefined ? pinned(actor) : BigInt((frame as KitFrame).grant.generation);
		const subjectGeneration = reconciliation?.generation ?? pinned(subject);
		const target =
			kind === "revokeMember"
				? (role("target") ?? role("removedMember"))
				: kind.endsWith("Invitation")
					? plan.invitationId
					: kind === "delete" || kind === "move"
						? resource.id
						: subject;
		const journalEntry = {
			tenantId: plan.tenantId,
			family: resource.type,
			resourceId: resource.id,
			namespace: kind === "delete" || kind === "move" ? `lifecycle:${kind}` : "mutation",
			kind,
			nativeKey: plan.idempotencyKey,
			nativeFingerprint: plan.idempotencyFingerprint,
			incarnation: plan.incarnationId,
			version:
				reconciliation === undefined
					? NATIVE_JOURNAL_VERSION
					: (plan.expectedResourceVersion ?? NATIVE_JOURNAL_VERSION),
			expectedRevision:
				mode === "replay" ? replayedRevision(kind, plan) : plan.expectedSharingRevision,
			resultRevision: plan.resultingSharingRevision,
			eventId: plan.eventId ?? null,
			actor,
			actorGeneration,
			subject,
			subjectGeneration,
			target,
			participants: [
				{ role: "actor", subject: actor, generation: actorGeneration },
				{ role: "subject", subject, generation: subjectGeneration },
			],
			...(reconciliation === undefined ? {} : { attribution: "reconciler" as const }),
		} as unknown as JournalEntry;
		const keyOf = () => ({
			tenantId: plan.tenantId,
			family: resource.type,
			resourceId: resource.id,
			incarnation: plan.incarnationId as string,
			invitationId: plan.invitationId as string,
		});
		try {
			if (mode === "replay" || reconciliation !== undefined) {
				await journal.verify(statement, journalEntry);
				return;
			}
			await journal.complete(statement, journalEntry);
			if (kind === "issueInvitation")
				await journal.linkInvitation(statement, {
					...keyOf(),
					issuer: actor,
					issuerGeneration: actorGeneration,
					recipient: subject as string,
					recipientGeneration: subjectGeneration,
					issueKey: plan.idempotencyKey as string,
				});
			else if (kind === "acceptInvitation" || kind === "revokeInvitation")
				await journal.settleInvitation(statement, {
					...keyOf(),
					settledBy: plan.eventId as string,
				});
		} catch (error) {
			throw error instanceof Refusal
				? new BridgeError("EVIDENCE_MISSING", `journal ${error.reason}`)
				: error;
		}
	};

	/**
	 * Every bound invocation starts here: frame, tenant and actor checks, the effect preconditions
	 * (an armed kit and a native idempotency key, E1), then the preflight.
	 */
	const begin = async (invocation: Invocation, request: Request): Promise<void> => {
		if (closed) refusal("NOT_ATTACHED", "kit closed");
		const frame = frames.getStore();
		const own = frame !== undefined && frame.kit === kitRef ? frame : undefined;
		if (request.kind === "direct" && own === undefined) refusal("NO_INVOCATION");
		if (pinnedTenant !== undefined && request.tenantId !== pinnedTenant)
			refusal("EVIDENCE_MISSING", "foreign_tenant");
		if (
			own !== undefined &&
			(request.tenantId !== own.grant.tenant ||
				request.actor.type !== "user" ||
				request.actor.id !== own.grant.actor)
		)
			refusal("PIN_MISMATCH");
		// Every effect needs the armed journal: before arming no Sharing state may exist, so an
		// unarmed kit refuses every command and lifecycle operation. A journaled effect needs its
		// native key (a direct command's fingerprint is derived by Sharing from the command; a
		// lifecycle delete or move supplies both). Initialization writes no action (E7).
		const lifecycle = request.kind === "lifecycle";
		if ((lifecycle || request.operation === "execute") && armed === undefined)
			refusal("EVIDENCE_MISSING", "unarmed");
		if (
			(request.operation === "execute" || (lifecycle && request.operation !== "initialize")) &&
			(request.idempotencyKey === undefined ||
				(lifecycle && request.idempotencyFingerprint === undefined))
		)
			refusal("EVIDENCE_MISSING", "idempotencyKey");
		invocations.set(invocation, Object.freeze({ request, frame: own }));
		// Lifecycle calls may already own the only connection. Their transaction fence
		// verifies the activation, epoch and participants before returning a result.
		if (lifecycle) return;
		const facts = await snapshotRead(async (run) => {
			await checkActivation(run);
			if (!own) return;
			await checkEpoch(run, own.grant);
			const answer = await read({ query: run }, own.grant.tenant, [
				{ type: "user", id: own.grant.actor, expectedGeneration: BigInt(own.grant.generation) },
			]);
			assertOpen();
			if (!answer.verified) refusal("EVIDENCE_MISSING", answer.reason);
			return scopeFacts(run, own.grant.tenant);
		});
		if (!own || !facts) return;
		await checkSession(own.grant);
		assertOpen();
		invocationFacts.set(invocation, facts);
		mintScope(own.grant.tenant, request.actor, own.grant.generation, facts);
	};
	const dispatch = Object.freeze({ begin });

	// 7. Attachment: every adapter, then the Sharing runtime. Any refusal is INVALID_OPTIONS.
	const attach = async (built: {
		readonly adapters: Readonly<Record<string, object>>;
		readonly sharing: object;
		readonly executor: object;
	}): Promise<void> => {
		executor = built.executor as NonNullable<typeof executor>;
		sharing = built.sharing;
		try {
			for (const [type, adapter] of Object.entries(built.adapters)) {
				const descriptor = captured.descriptors[type];
				const fence = fences.get(type);
				if (descriptor === undefined || fence === undefined)
					invalid(`no bound adapter for "${type}"`);
				attachments.set(
					type,
					bridge.attachAdapter(adapter, {
						protocol: bridge.protocol,
						dialect: captured.dialect,
						executor: built.executor,
						context: descriptor,
						pageIdentity,
						identity: identity.identity,
						fence,
						kitToken,
						dispatch,
					}),
				);
			}
			bridge.attachSharingRuntime(built.sharing, { kitToken, identity: identity.identity });
		} catch (cause) {
			if (cause instanceof RolebookConfigurationError) throw cause;
			const error = new RolebookConfigurationError(
				"INVALID_OPTIONS",
				`the bound kit could not attach to the membership bridge: ${cause instanceof Error ? cause.message : String(cause)}`,
			);
			(error as { cause?: unknown }).cause = cause;
			throw error;
		}
	};

	const fences = new Map<string, Fence>();
	for (const type of Object.keys(captured.descriptors)) fences.set(type, fenceFor(type));

	const policy = `bound:${binding.deploymentId}:${binding.expectedCatalog.length}:${framed([binding.expectedSource, binding.expectedCatalog])}`;

	/** The operator's own precondition: an open kit, outside every admitted frame. */
	const operatorCall = (): void => {
		requireOpen();
		if (frames.getStore() !== undefined)
			invalid("operator work never runs inside admitted work or a Sharing transaction");
	};
	const requireArmed = (): Armed => {
		operatorCall();
		if (armed === undefined) invalid("the bound kit is not armed with a reconciliation seal");
		return armed;
	};
	const hostConnection = connection as BindingPgPool | InspectionSqliteDatabase;
	// 8. The operator: offline enrollment, arming (journal, issuer, reconciler with hook approval
	// by identity for this kit's token on Wave 2's own transaction owner, first admission).
	const operator: BoundOperator = Object.freeze({
		async activate(operationId: string) {
			operatorCall();
			const result = await settled(
				createMembershipActivator(
					captured.verifier.options,
					captured.verifier.context,
					ormRunner === undefined,
					captured.runtimeRole,
				).activate(hostConnection, operationId, seal),
			);
			if (result.status === "refused") return result;
			return Object.freeze({ status: result.status, activation: encodeActivation(result.seal) });
		},
		lifecycle() {
			requireArmed();
			if (!seal) invalid("tenancy.activation is required for lifecycle operations");
			return createMembershipLifecycle({
				binding,
				seal,
				connection: hostConnection,
				reconcile: operator.reconcile,
				authorize: requireOpen,
				executor: executor as object,
				...(hooks ? { hooks } : {}),
			});
		},
		async enroll() {
			operatorCall();
			return createMembershipEnroller(
				captured.verifier.options,
				captured.verifier.context,
				ormRunner === undefined,
			).enroll(hostConnection);
		},
		arm(value: ReconciliationSeal) {
			operatorCall();
			if (armed !== undefined) invalid("a bound kit is armed once");
			const seal = captureSeal(value);
			const issuer = removalIssuer(binding.deploymentId, seal.epoch);
			armed = Object.freeze({
				journal: createActionJournal(binding, seal),
				issuer,
				reconciler: createMembershipReconciler(
					binding,
					seal,
					issuer,
					sharing as object,
					executor as object,
					Object.freeze({
						approve: (hooks: object) => bridge.authorizeBoundHooks(kitToken, hooks),
						connection: hostConnection,
					}),
				),
				admitter: createMembershipAdmitter(binding, seal, hostConnection, executor as object),
			});
		},
		async admitFirst(request) {
			const { admitter } = requireArmed();
			return settled(runtime.guardAdmission(requireOpen, () => admitter.admit(request)));
		},
		async reconcile(phase: ReconciliationPhase, mandate: ReconciliationMandate) {
			const { issuer, reconciler } = requireArmed();
			if (phase !== "start" && phase !== "step" && phase !== "finish")
				invalid("a reconciliation phase is start, step or finish");
			let authority: ReturnType<Issuer["issue"]>;
			try {
				authority = issuer.issue({ ...mandate, phase });
				activeAuthorities.add(authority);
			} catch (error) {
				if (error instanceof Refusal)
					return Object.freeze({ status: "refused" as const, reason: error.reason });
				throw error;
			}
			try {
				const request = Object.freeze({
					tenantId: mandate.tenantId,
					subjectId: mandate.subjectId,
					operationId: mandate.operationId,
					expectedGeneration: mandate.expectedGeneration,
					intent: mandate.intent,
					nextM: mandate.nextM,
					nextU: mandate.nextU,
					authority,
				});
				// A close revokes the authority: every statement re-authorizes, so a phase still waiting
				// on a lock rolls back before COMMIT, and the caller is told KIT_CLOSED.
				if (phase !== "step") return await settled(reconciler[phase](request));
				// Cleanup runs through the attached Sharing runtime, inside this kit's frame: the
				// operator is the admitted actor, the removed subject an inactive witness (E5).
				const frame: KitFrame = Object.freeze({
					kit: kitRef as object,
					grant: Object.freeze({
						actor: mandate.actor,
						tenant: mandate.tenantId,
						deploymentId: binding.deploymentId,
						generation: mandate.actorGeneration.toString(),
					}),
					reconciliation: Object.freeze({
						subject: mandate.subjectId,
						generation: mandate.expectedGeneration,
					}),
				});
				return await settled(frames.run(frame, () => reconciler.step(request)));
			} finally {
				activeAuthorities.delete(authority);
				issuer.revoke(authority);
			}
		},
	});

	const handle: BoundKitHandle = Object.freeze(
		Object.assign(Object.create(null) as object, {
			mode: captured.mode,
			policy,
			closed: () => closed,
			async admit(session: SessionFacts, selection: Selection): Promise<BoundAdmission> {
				const none = Object.freeze({ status: "no_active_organization" as const });
				const actor = session?.actor;
				if (!isScopeActor(actor)) return none;
				// Only private legacy fixtures can admit synthetic actor-only facts.
				const sessionCurrent = session.sessionCurrent;
				if (seal && !sessionCurrent) return none;
				let tenant: unknown;
				if (pinnedTenant !== undefined) {
					if (selection?.kind === "route" && selection.tenantId !== pinnedTenant) return none;
					tenant = pinnedTenant;
				} else if (selection?.kind === "route") tenant = selection.tenantId;
				else if (selection?.kind === "active")
					tenant = await settled(Promise.resolve().then(() => selection.resolveTenant({ actor })));
				else return none;
				if (!isScopeTenant(tenant)) return none;
				const selected = tenant;
				// Establish the snapshot after application selection. Check the original session last,
				// so an invalidation before this snapshot cannot be mistaken for a successor login.
				const verify = async (run: ScopedStatement): Promise<BoundAdmission> => {
					await checkActivation(run);
					const answer = await read({ query: run }, selected, [{ type: "user", id: actor }]);
					if (!answer.verified) return none;
					const epoch = seal ? await lifecycleEpoch(run, selected, actor) : undefined;
					const generation = (answer.evidence.subjects[0] as { generation: bigint }).generation;
					return Object.freeze({
						status: "ready" as const,
						grant: Object.freeze({
							actor,
							tenant: selected,
							deploymentId: binding.deploymentId,
							generation: generation.toString(),
							...(epoch === undefined ? {} : { lifecycleEpoch: epoch }),
							...(seal ? { restoreEpoch: seal.epoch } : {}),
							...(sessionCurrent ? { sessionCurrent } : {}),
						}),
					});
				};
				const snapshot = await settled(snapshotRead(verify));
				// Release the snapshot's connection before querying the session adapter. A
				// lifecycle change after the snapshot leaves the grant pinned to the old epoch.
				if (snapshot.status === "ready" && sessionCurrent && !(await settled(sessionCurrent())))
					return none;
				return snapshot;
			},
			async run<T>(grant: AdmittedGrant, work: () => Promise<T>): Promise<T> {
				requireOpen();
				return frames.run(Object.freeze({ kit: kitRef as object, grant }), work);
			},
			tenant(grant: AdmittedGrant): unknown {
				const kit = kitRef as BoundKit;
				const target = kit.sharing.forTenant({
					tenantId: grant.tenant,
					actor: { type: "user", id: grant.actor },
				}) as unknown as Record<string, unknown>;
				const facade: Record<string, unknown> = Object.create(null);
				for (const method of DIRECT_METHODS) {
					const call = target[method];
					if (typeof call !== "function") continue;
					facade[method] = (...args: unknown[]) =>
						handle.run(grant, () => Reflect.apply(call, target, args) as Promise<unknown>);
				}
				return Object.freeze(facade);
			},
			assertAuthModels(resolved: ResolvedBetterAuthTables) {
				const own = captured.tables;
				// The schema is resolved live (`search_path`), before DDL and on every readiness probe.
				if (
					resolved?.user !== own.user ||
					resolved.userId !== own.userId ||
					resolved.userEmail !== own.userEmail ||
					resolved.userEmailVerified !== own.userEmailVerified ||
					resolved.userName !== own.userName
				)
					refuse(
						"IDENTITY_SCHEMA_MISMATCH",
						"Better Auth's user model must be the kit's captured one",
					);
				// A user table named like a ledger, Sharing or control relation is refused at
				// construction (`captureBinding`), before this kit exists.
			},
			sameDatabase: (database: unknown) => database === connection,
			ormRunner,
			operator,
		}),
	) as BoundKitHandle;

	const arm = sealBoundArm(
		Object.freeze({
			identity: identity.identity,
			pageIdentity,
			fenceFor: (type: string) => {
				const fence = fences.get(type);
				if (fence === undefined) invalid(`no bound fence for "${type}"`);
				return fence as unknown as (...args: never[]) => Promise<unknown>;
			},
			readEligibleSubjects,
			attach,
			register(kit: object) {
				kitRef = kit;
				if (seal) operator.arm(seal);
				registerBoundKit(kit, handle);
			},
			onClose() {
				closed = true;
				for (const authority of activeAuthorities) armed?.issuer.revoke(authority);
				activeAuthorities.clear();
			},
			async activationReady() {
				try {
					await snapshotRead(checkActivation);
					return !closed;
				} catch {
					return false;
				}
			},
			beforeApply: ormRunner === undefined ? undefined : () => ormRunner.prove(),
			relations: boundRelations(binding, captured.tables, ormRunner === undefined),
		}) satisfies BoundArm,
	);
	const capturedStorage: CapturedStorage = Object.freeze({
		delegated: false as const,
		storage,
		dialect: captured.dialect,
	});
	// 6. The kit, built from captured copies only.
	return (await buildBetterAuthSharing(
		factoryOptions(captured, storage),
		undefined,
		capturedStorage,
		arm,
	)) as unknown as BoundKit;
}
