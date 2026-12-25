/**
 * ROLEBOOK-76 delegated outcomes: one `(lookup_key, 0)` row per stable lookup key, written either
 * as the effect's `receipt` or the resolver's terminal `void`. Both compete for the SAME unique
 * row; the loser re-reads the winner and a losing effect rolls back every business/audit write.
 *
 * The lookup key binds only tenant, idempotency key, dispatch mode, actor, represented subject
 * and profile, so a retry replays its committed receipt after any grant/policy change. A missing
 * row never proves non-execution: only the resolver's atomic void insert does. The externally
 * held restore epoch is admitted before every lookup, replay and insert.
 */
import {
	canonicalValueJson,
	createDecisionEvent,
	type DecisionEvent,
	type ResourceRef,
} from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import {
	DELEGATED_PROFILES,
	DELEGATION_LIMITS,
	type DelegatedProfile,
	type DelegationChainWitness,
	type DelegationWitness,
} from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";
import {
	getInternalDelegationResolver,
	type DelegationGrantService,
	type DelegationGrantSession,
	type LockChainInput,
	isRetryableTransactionError,
} from "./delegated-grant-service.js";
import {
	captureDelegatedDispatch,
	delegatedIntentDigest,
	delegatedLookupKey,
} from "./delegated-grants.js";
import { isLeaseGate, type AdmittedRestoreEpochGate } from "./restore-epoch.js";

/** The stable identity an outcome is keyed by. Never contains a grant id or revision. */
export interface DelegatedOutcomeIdentity {
	readonly tenantId: string;
	readonly idempotencyKey: string;
	readonly actor: ResourceRef;
	readonly representedSubject: ResourceRef;
	readonly profile: DelegatedProfile;
}

export interface DelegatedOutcomeRow {
	readonly lookupKey: string;
	readonly attempt: 0;
	readonly tenantId: string;
	readonly actorType: string;
	readonly actorId: string;
	readonly subjectType: string;
	readonly subjectId: string;
	readonly mode: "delegated";
	readonly profile: DelegatedProfile;
	readonly intentDigest: string;
	readonly kind: "receipt" | "void";
	readonly authorityEpoch: string;
	/** Canonical JSON of the committed receipt; `null` for a void. */
	readonly receipt: string | null;
	/** Canonical JSON of the non-authoritative witness; `null` for a void. */
	readonly witness: string | null;
	/** The effect's seal deadline; `null` for a void. */
	readonly effectDeadline: number | null;
	readonly recordedAt: number;
}

/** Evidence from the protected journal, decoded under its stored schema and actor-scoped slot. */
export type ProtectedSlot =
	| { readonly kind: "direct" }
	| {
			readonly kind: "delegated";
			readonly delegatedLookupKey: string;
			readonly intentDigest: string;
			readonly receipt: unknown;
	  }
	| { readonly kind: "unverifiable" };

/** Persistence an SQL adapter supplies for one open transaction. */
export interface DelegatedOutcomeSession {
	markRollbackOnly?(error: unknown): void;
	sealInstant(): Promise<number>;
	readProtectedSlot?(identity: DelegatedOutcomeIdentity): Promise<ProtectedSlot | undefined>;
	/** Reads the `(lookup_key, 0)` row of exactly this trusted tenant; another tenant's row is absent. */
	readOutcome(tenantId: string, lookupKey: string): Promise<unknown>;
	/**
	 * Required pre-work slot check: returns `true` when `(lookup_key, 0)` is already occupied by a
	 * different tenant (without returning any foreign row data). Callers fail closed as unavailable
	 * before running protected work so a foreign slot collision never fails only after side effects.
	 */
	isOutcomeSlotOccupiedByOtherTenant(tenantId: string, lookupKey: string): Promise<boolean>;
	/** Inserts the `(lookup_key, 0)` row; false when that row already exists. */
	insertOutcome(row: DelegatedOutcomeRow): Promise<boolean>;
}

/**
 * The restore/authority epoch held OUTSIDE the restorable database. `admitted()` must resolve to
 * literally `true`; a restored or unadmitted epoch keeps every outcome unavailable.
 */
export interface RestoreEpochGate {
	readonly epoch: string;
	admitted(): Promise<boolean>;
}

export class DelegatedOutcomeUnavailableError extends Error {
	readonly code = "DELEGATED_OUTCOME_UNAVAILABLE";
	constructor() {
		super("Delegated outcome evidence is unavailable");
		this.name = "DelegatedOutcomeUnavailableError";
	}
}

/** The effect lost the `(lookup_key, 0)` row: its whole transaction must roll back. */
export class DelegatedOutcomeLostError extends Error {
	readonly code = "DELEGATED_OUTCOME_LOST";
	constructor() {
		super("Delegated effect lost its outcome row and must roll back");
		this.name = "DelegatedOutcomeLostError";
	}
}

export type StoredOutcome =
	| { readonly kind: "receipt"; readonly receipt: unknown; readonly recordedAt: number }
	| { readonly kind: "void"; readonly recordedAt: number };

/**
 * Opaque, consumable evidence that ONE lookup, on ONE outcome session (one registered transaction
 * attempt), found no row for ONE handle. It is the only way to record a receipt and must be
 * checked (`assertEmptyOutcomeProof`) before protected work starts. Any later lookup of the same
 * handle (even one that throws) invalidates it; recording consumes it.
 */
export interface EmptyOutcomeProof {
	readonly kind: "rolebook/delegated-empty-outcome-proof/v1";
}

/** A decoded row (or its absence) before any proof is minted. */
type DecodedOutcome =
	| { readonly status: "none" }
	| { readonly status: "conflict" }
	| ({ readonly status: "found" } & StoredOutcome);

export type OutcomeLookup =
	| { readonly status: "none"; readonly proof: EmptyOutcomeProof }
	| { readonly status: "conflict" }
	| ({ readonly status: "found" } & StoredOutcome);

function exactKeys(value: object, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => own.includes(key));
}

function validRef(value: unknown): value is ResourceRef {
	return (
		value !== null &&
		typeof value === "object" &&
		exactKeys(value, ["type", "id"]) &&
		validOpaqueId((value as ResourceRef).type) &&
		validOpaqueId((value as ResourceRef).id)
	);
}

/**
 * Captures the identity and derives the key; throws `TypeError` for malformed input. `admits`
 * decides which idempotency keys are well-formed; only the agent-run runtime replaces it.
 */
export function captureOutcomeIdentity(
	raw: DelegatedOutcomeIdentity,
	admits: (value: unknown) => boolean = validOpaqueId,
): DelegatedOutcomeIdentity & {
	readonly lookupKey: string;
} {
	const value = captureUntrusted(raw) as DelegatedOutcomeIdentity | undefined;
	if (
		value === undefined ||
		value === null ||
		typeof value !== "object" ||
		!exactKeys(value, ["tenantId", "idempotencyKey", "actor", "representedSubject", "profile"]) ||
		!validOpaqueId(value.tenantId) ||
		!admits(value.idempotencyKey) ||
		!validRef(value.actor) ||
		!validRef(value.representedSubject) ||
		!(DELEGATED_PROFILES as readonly string[]).includes(value.profile)
	)
		throw new TypeError("Invalid delegated outcome identity");
	const identity = {
		tenantId: value.tenantId,
		idempotencyKey: value.idempotencyKey,
		actor: Object.freeze({ type: value.actor.type, id: value.actor.id }),
		representedSubject: Object.freeze({
			type: value.representedSubject.type,
			id: value.representedSubject.id,
		}),
		profile: value.profile,
	};
	return Object.freeze({ ...identity, lookupKey: delegatedLookupKey(identity, admits) });
}

/**
 * Admits the externally held restore epoch and returns it, read exactly once: the same epoch
 * string is then used for decoding and writing, so a gate cannot answer differently later.
 */
async function admit(gate: RestoreEpochGate): Promise<string> {
	let admitted: unknown;
	let epoch: unknown;
	try {
		epoch = gate?.epoch;
		admitted = validOpaqueId(epoch) ? await gate.admitted() : false;
	} catch {
		admitted = false;
	}
	if (admitted !== true) throw new DelegatedOutcomeUnavailableError();
	return epoch as string;
}

const MAX_INSTANT = 8_640_000_000_000_000;
const MAX_WITNESS_JSON_LENGTH = 4_096;
const WITNESS_CAPTURE_NODES = 32;
const validInstant = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_INSTANT;

/**
 * Strict, bounded v1 witness decoder shared by recording (`recordDelegatedReceipt`,
 * `effectDeadline`) and replay (`decodeOutcome`). Validates schema version, chain length (`1..2`),
 * distinct grant IDs, incarnation IDs, positive integer revisions, expiries, exact keys, and that
 * `chainExpiresAt` equals the earliest entry's `expiresAt`.
 */
function decodeWitnessV1(raw: unknown): DelegationWitness | undefined {
	const captured = captureUntrusted(raw, { maxNodes: WITNESS_CAPTURE_NODES });
	if (
		captured === undefined ||
		captured === null ||
		typeof captured !== "object" ||
		Array.isArray(captured) ||
		!exactKeys(captured, ["schema", "chain", "chainExpiresAt"])
	)
		return undefined;
	const candidate = captured as {
		readonly schema?: unknown;
		readonly chain?: unknown;
		readonly chainExpiresAt?: unknown;
	};
	if (
		candidate.schema !== "rolebook/delegation-witness/v1" ||
		!Array.isArray(candidate.chain) ||
		candidate.chain.length < 1 ||
		candidate.chain.length > DELEGATION_LIMITS.maxChainLength
	)
		return undefined;
	const seenIds = new Set<string>();
	const decodedChain: DelegationChainWitness[] = [];
	for (const rawEntry of candidate.chain) {
		if (
			rawEntry === null ||
			typeof rawEntry !== "object" ||
			Array.isArray(rawEntry) ||
			!exactKeys(rawEntry, ["id", "incarnation", "revision", "expiresAt"])
		)
			return undefined;
		const entry = rawEntry as {
			readonly id?: unknown;
			readonly incarnation?: unknown;
			readonly revision?: unknown;
			readonly expiresAt?: unknown;
		};
		if (
			!validOpaqueId(entry.id) ||
			seenIds.has(entry.id) ||
			!validOpaqueId(entry.incarnation) ||
			typeof entry.revision !== "number" ||
			!Number.isSafeInteger(entry.revision) ||
			entry.revision < 1 ||
			!validInstant(entry.expiresAt)
		)
			return undefined;
		seenIds.add(entry.id);
		decodedChain.push(
			Object.freeze({
				id: entry.id,
				incarnation: entry.incarnation,
				revision: entry.revision,
				expiresAt: entry.expiresAt,
			}),
		);
	}
	const earliest = Math.min(...decodedChain.map((entry) => entry.expiresAt));
	if (!validInstant(candidate.chainExpiresAt) || candidate.chainExpiresAt !== earliest)
		return undefined;
	return Object.freeze({
		schema: "rolebook/delegation-witness/v1" as const,
		chain: Object.freeze(decodedChain),
		chainExpiresAt: earliest,
	});
}

/**
 * Decodes a stored row against the caller's identity. A row that does not decode, belongs to
 * another identity or was written under another restore epoch is unavailable evidence.
 */
function decodeOutcome(
	value: unknown,
	identity: ReturnType<typeof captureOutcomeIdentity>,
	epoch: string,
	intentDigest: string,
): DecodedOutcome {
	if (value === undefined) return Object.freeze({ status: "none" as const });
	const row = value as Partial<DelegatedOutcomeRow> | null;
	if (
		row === null ||
		typeof row !== "object" ||
		row.lookupKey !== identity.lookupKey ||
		row.attempt !== 0 ||
		row.tenantId !== identity.tenantId ||
		row.actorType !== identity.actor.type ||
		row.actorId !== identity.actor.id ||
		row.subjectType !== identity.representedSubject.type ||
		row.subjectId !== identity.representedSubject.id ||
		row.mode !== "delegated" ||
		row.profile !== identity.profile ||
		typeof row.intentDigest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/.test(row.intentDigest) ||
		row.authorityEpoch !== epoch ||
		!validInstant(row.recordedAt)
	)
		throw new DelegatedOutcomeUnavailableError();
	let receipt: unknown;
	if (row.kind === "receipt") {
		if (
			typeof row.receipt !== "string" ||
			typeof row.witness !== "string" ||
			row.witness.length > MAX_WITNESS_JSON_LENGTH ||
			!validInstant(row.effectDeadline)
		)
			throw new DelegatedOutcomeUnavailableError();
		let parsedWitness: unknown;
		try {
			receipt = JSON.parse(row.receipt);
			parsedWitness = JSON.parse(row.witness);
		} catch {
			throw new DelegatedOutcomeUnavailableError();
		}
		const decodedWitness = decodeWitnessV1(parsedWitness);
		if (
			decodedWitness === undefined ||
			row.effectDeadline > decodedWitness.chainExpiresAt ||
			row.recordedAt >= row.effectDeadline
		)
			throw new DelegatedOutcomeUnavailableError();
	} else if (
		row.kind !== "void" ||
		row.receipt !== null ||
		row.witness !== null ||
		row.effectDeadline !== null
	)
		throw new DelegatedOutcomeUnavailableError();
	if (row.intentDigest !== intentDigest) return Object.freeze({ status: "conflict" as const });
	return Object.freeze(
		row.kind === "receipt"
			? { status: "found" as const, kind: "receipt" as const, receipt, recordedAt: row.recordedAt }
			: { status: "found" as const, kind: "void" as const, recordedAt: row.recordedAt },
	);
}

/**
 * One captured delegated-outcome request: the identity, its stable lookup key and the immutable
 * intent digest, computed ONCE from a one-shot capture of the caller's values. Lookup and receipt
 * recording both take this handle, so a receipt can only be recorded under exactly the key and
 * digest that were looked up, even if the caller's intent object is mutated in between.
 */
export interface DelegatedOutcomeHandle {
	readonly identity: ReturnType<typeof captureOutcomeIdentity>;
	readonly intentDigest: string;
}

/** Handles created here, each with its CURRENT proof and lookup generation counter. */
const handles = new WeakMap<
	DelegatedOutcomeHandle,
	{ proof: EmptyOutcomeProof | undefined; generation: number }
>();
/** Live proofs: the handle and the exact outcome session object (attempt) that produced them. */
const proofs = new WeakMap<
	EmptyOutcomeProof,
	{ readonly handle: DelegatedOutcomeHandle; readonly session: DelegatedOutcomeSession }
>();

/** Captures identity and intent once; throws `TypeError` for malformed input. */
export function prepareDelegatedOutcome(
	input: {
		readonly identity: DelegatedOutcomeIdentity;
		readonly intent: unknown;
	},
	admits: (value: unknown) => boolean = validOpaqueId,
): DelegatedOutcomeHandle {
	const identity = captureOutcomeIdentity(input.identity, admits);
	const intentDigest = delegatedIntentDigest({ profile: identity.profile, intent: input.intent });
	const handle: DelegatedOutcomeHandle = Object.freeze({ identity, intentDigest });
	handles.set(handle, { proof: undefined, generation: 0 });
	return handle;
}

const attemptGates = new WeakMap<DelegatedOutcomeHandle, AdmittedRestoreEpochGate>();

export function delegatedHandleFromDigest(
	identity: ReturnType<typeof captureOutcomeIdentity>,
	intentDigest: string,
	gate: AdmittedRestoreEpochGate,
) {
	const handle = Object.freeze({ identity, intentDigest });
	handles.set(handle, { proof: undefined, generation: 0 });
	attemptGates.set(handle, gate);
	return handle;
}

async function readPair(
	session: DelegatedOutcomeSession,
	handle: DelegatedOutcomeHandle,
	gate: RestoreEpochGate,
	epoch: string,
): Promise<DecodedOutcome> {
	const { identity, intentDigest } = handle;
	const bound = attemptGates.get(handle);
	const readSlot = session.readProtectedSlot;
	if (
		(identity.profile !== "check" && !bound) ||
		(bound && (bound !== gate || bound.epoch !== epoch || typeof readSlot !== "function"))
	)
		throw new DelegatedOutcomeUnavailableError();
	if (isLeaseGate(gate) && (!(await gate.admitted()) || !gate.validAt(await session.sealInstant())))
		throw new DelegatedOutcomeUnavailableError();
	const slot = await readSlot?.call(session, identity);
	const raw = await readTenantOutcomeOrFailOnForeignSlot(
		session,
		identity.tenantId,
		identity.lookupKey,
	);
	const outcome = decodeOutcome(raw, identity, epoch, intentDigest);
	if (!bound && !readSlot) return outcome;
	const kind = (raw as DelegatedOutcomeRow | undefined)?.kind;
	const same = slot?.kind === "delegated" && slot.delegatedLookupKey === identity.lookupKey;
	if (kind === "receipt" && outcome.status === "conflict") return outcome;
	if (slot?.kind === "unverifiable") throw new DelegatedOutcomeUnavailableError();
	if (kind === "receipt") {
		if (
			!same ||
			slot.intentDigest !== intentDigest ||
			outcome.status !== "found" ||
			outcome.kind !== "receipt" ||
			canonicalValueJson(slot.receipt) !== canonicalValueJson(outcome.receipt)
		)
			throw new DelegatedOutcomeUnavailableError();
	} else if (same) throw new DelegatedOutcomeUnavailableError();
	else if (slot && kind === undefined) return { status: "conflict" };
	return outcome;
}

function stateOf(handle: DelegatedOutcomeHandle) {
	const state = handles.get(handle);
	if (!state) throw new TypeError("Unknown delegated outcome handle");
	return state;
}

/**
 * Throws `TypeError` unless `proof` is the handle's current, unconsumed empty-lookup proof from
 * this very outcome session. Integration calls it immediately before entering protected work;
 * `recordDelegatedReceipt` repeats it and consumes the proof. A proof from a rolled-back or earlier
 * attempt (another session object), a superseded lookup, or another handle is rejected.
 */
export function assertEmptyOutcomeProof(input: {
	readonly session: DelegatedOutcomeSession;
	readonly handle: DelegatedOutcomeHandle;
	readonly proof: EmptyOutcomeProof;
}): void {
	const state = stateOf(input.handle);
	const owner = proofs.get(input.proof);
	if (
		owner === undefined ||
		state.proof !== input.proof ||
		owner.handle !== input.handle ||
		owner.session !== input.session
	)
		throw new TypeError("Record requires this attempt's own empty outcome lookup");
}

async function readTenantOutcomeOrFailOnForeignSlot(
	session: DelegatedOutcomeSession,
	tenantId: string,
	lookupKey: string,
): Promise<unknown> {
	const raw = await session.readOutcome(tenantId, lookupKey);
	if (raw !== undefined) return raw;
	if (typeof session.isOutcomeSlotOccupiedByOtherTenant !== "function")
		throw new DelegatedOutcomeUnavailableError();
	let occupied: unknown;
	try {
		occupied = await session.isOutcomeSlotOccupiedByOtherTenant(tenantId, lookupKey);
	} catch {
		throw new DelegatedOutcomeUnavailableError();
	}
	if (occupied !== false) throw new DelegatedOutcomeUnavailableError();
	return undefined;
}

/**
 * Inside the effect transaction, BEFORE grant resolution and before any callback: a committed
 * receipt with the same intent replays, a void is terminal, another intent conflicts. Every call
 * bumps the handle's lookup generation and invalidates any previous proof before awaiting, so an
 * older overlapping lookup can never revive a superseded empty proof.
 */
export async function lookupDelegatedOutcome(input: {
	readonly session: DelegatedOutcomeSession;
	readonly gate: RestoreEpochGate;
	readonly handle: DelegatedOutcomeHandle;
}): Promise<OutcomeLookup> {
	const handle = input.handle;
	const state = stateOf(handle);
	// Advance generation and reset BEFORE reading any other input property or awaiting: a throwing
	// getter on `session`/`gate` or an overlapping lookup leaves no previous proof behind.
	state.generation += 1;
	const generation = state.generation;
	state.proof = undefined;
	const session = input.session;
	const gate = input.gate;
	const epoch = await admit(gate);
	const lookup = await readPair(session, handle, gate, epoch);
	if (isLeaseGate(gate) && (!(await gate.admitted()) || !gate.validAt(await session.sealInstant())))
		throw new DelegatedOutcomeUnavailableError();
	if (lookup.status !== "none") return lookup;
	if (state.generation !== generation) throw new DelegatedOutcomeUnavailableError();
	const proof: EmptyOutcomeProof = Object.freeze({
		kind: "rolebook/delegated-empty-outcome-proof/v1" as const,
	});
	proofs.set(proof, Object.freeze({ handle, session }));
	state.proof = proof;
	return Object.freeze({ status: "none" as const, proof });
}

/**
 * Write admission runs after the transaction's current route gate and before any resource lock.
 * A committed retry must survive a stale grant selector. Only an empty pair discovers a chain.
 */
export async function beginDelegatedWrite(input: {
	readonly session: DelegatedOutcomeSession;
	readonly grantSession: () => Promise<DelegationGrantSession>;
	readonly service: DelegationGrantService;
	readonly gate: AdmittedRestoreEpochGate;
	readonly handle: DelegatedOutcomeHandle;
	readonly dispatch: unknown;
}) {
	const { session, grantSession, service, gate, handle } = input;
	if (attemptGates.get(handle) !== gate || !session.markRollbackOnly)
		throw new DelegatedOutcomeUnavailableError();
	const dispatch = captureDelegatedDispatch(input.dispatch);
	const { identity } = handle;
	if (
		!dispatch ||
		canonicalValueJson(dispatch.actor) !== canonicalValueJson(identity.actor) ||
		canonicalValueJson(dispatch.representedSubject) !==
			canonicalValueJson(identity.representedSubject)
	)
		return { status: "refused" } as const;
	const lookup = await lookupDelegatedOutcome({ session, gate, handle });
	if (lookup.status !== "none") return lookup;
	const resolver = getInternalDelegationResolver(service);
	if (!resolver) throw new DelegatedOutcomeUnavailableError();
	const grants = await grantSession();
	const result = await resolver.discoverChain({
		session: grants,
		tenantId: identity.tenantId,
		profile: identity.profile,
		trustedActor: identity.actor,
		dispatch,
	});
	if (!result.ok) return { status: "refused" } as const;
	return Object.freeze({
		status: "new" as const,
		proof: lookup.proof,
		selection: result.selection,
		// The native writer acquires R, policy and party fences before calling this.
		// Keep the grant rows, selection and empty-slot proof on the admitted attempt.
		async lockChain(
			input: Pick<LockChainInput, "tuples" | "policy" | "resolveAnchor"> & {
				readonly loadDurableContext?: import("./delegation-fact-registry.js").DurableContextLoader;
			},
		) {
			const loader = input.loadDurableContext;
			assertEmptyOutcomeProof({ handle, session, proof: lookup.proof });
			const locked = await resolver.lockChain({
				tuples: input.tuples,
				policy: input.policy,
				resolveAnchor: input.resolveAnchor,
				session: grants,
				selection: result.selection,
			});
			if (!locked.ok) return locked;
			let context: Readonly<Record<string, unknown>> | undefined;
			try {
				context = await locked.loadContext(loader);
			} catch (error) {
				if (isRetryableTransactionError(error)) throw error;
				throw new DelegatedOutcomeUnavailableError();
			}
			const now = await session.sealInstant();
			if (!(await gate.admitted()) || !gate.validAt(now) || now < locked.startedAt)
				throw new DelegatedOutcomeUnavailableError();
			if (now >= locked.witness.chainExpiresAt)
				return { ok: false, code: "REFUSED", reason: "time" } as const;
			assertEmptyOutcomeProof({ handle, session, proof: lookup.proof });
			return Object.freeze({
				ok: true as const,
				witness: locked.witness,
				representedSubject: locked.representedSubject,
				delegates: locked.delegates,
				startedAt: locked.startedAt,
				...(context && { context }),
			});
		},
	});
}

/** The effect's seal deadline: start + lifetime, never past the earliest chain expiry. */
export function effectDeadline(
	startedAt: number,
	maxLifetimeMs: number,
	witness: DelegationWitness,
): number {
	const decodedWitness = decodeWitnessV1(witness);
	if (
		!validInstant(startedAt) ||
		!Number.isSafeInteger(maxLifetimeMs) ||
		maxLifetimeMs < 1 ||
		decodedWitness === undefined
	)
		throw new DelegatedOutcomeUnavailableError();
	return Math.min(startedAt + maxLifetimeMs, decodedWitness.chainExpiresAt);
}

/**
 * Records the committed receipt as the effect's last write, at seal time, under the handle that
 * this attempt looked up and found absent. The proof is consumed atomically before any async
 * sealing step. The seal instant must satisfy `startedAt <= sealedAt < deadline`: a clock that
 * regressed below the attempt's start instant is unavailable, never a way to seal past real chain
 * expiry. Losing the row to a void or a concurrent receipt throws `DelegatedOutcomeLostError`;
 * the caller must roll back everything.
 */
interface ReceiptCommit {
	readonly session: DelegatedOutcomeSession;
	readonly gate: RestoreEpochGate;
	readonly handle: DelegatedOutcomeHandle;
	readonly proof: EmptyOutcomeProof;
	readonly receipt: unknown;
	readonly witness: DelegationWitness;
	readonly startedAt: number;
	readonly deadline: number;
}

export function recordDelegatedReceipt(
	input: ReceiptCommit,
): Promise<{ readonly sealedAt: number }> {
	return recordReceipt(input);
}

interface PairedCommit {
	readonly resources: readonly ResourceRef[];
	/** One final transaction seal over all participating identity, membership and resource dependencies. */
	readonly seal: () => Promise<number>;
	readonly recordProtected: (
		receipt: unknown,
		binding: import("./delegated-receipt.js").DelegatedReceiptBinding,
	) => Promise<void>;
	readonly appendDecision: (event: DecisionEvent) => Promise<void>;
}

/** All three writes run on the same adapter-owned transaction as the business effect and outbox. */
export async function commitDelegatedWrite(
	input: ReceiptCommit,
	commit: PairedCommit,
): Promise<{ readonly sealedAt: number }> {
	if (!input.session.markRollbackOnly) throw new DelegatedOutcomeUnavailableError();
	try {
		if (!attemptGates.has(input.handle) || input.handle.identity.profile === "check")
			throw new DelegatedOutcomeUnavailableError();
		return await recordReceipt(input, commit);
	} catch (error) {
		input.session.markRollbackOnly(error);
		throw error;
	}
}

async function recordReceipt(
	input: ReceiptCommit,
	commit?: PairedCommit,
): Promise<{ readonly sealedAt: number }> {
	const handle = input.handle;
	const session = input.session;
	const proof = input.proof;
	const state = stateOf(handle);
	assertEmptyOutcomeProof({ session, handle, proof });
	// Consume atomically BEFORE reading payload/gate getters or awaiting: a throwing getter on
	// `gate`, `receipt`, or `witness` still consumes the proof so it can never be reused.
	state.generation += 1;
	state.proof = undefined;
	proofs.delete(proof);
	const gate = input.gate;
	if (
		handle.identity.profile !== "check" &&
		(!attemptGates.has(handle) || typeof session.readProtectedSlot !== "function")
	)
		throw new DelegatedOutcomeUnavailableError();
	const rawReceipt = input.receipt;
	const rawWitness = input.witness;
	const startedAt = input.startedAt;
	const deadline = input.deadline;
	const identity = handle.identity;
	const capturedReceipt = captureUntrusted(rawReceipt);
	const decodedWitness = decodeWitnessV1(rawWitness);
	if (
		capturedReceipt === undefined ||
		decodedWitness === undefined ||
		!validInstant(startedAt) ||
		!validInstant(deadline) ||
		deadline <= startedAt ||
		// The effect may never seal after the earliest expiry of the chain that authorized it.
		deadline > decodedWitness.chainExpiresAt
	)
		throw new DelegatedOutcomeUnavailableError();
	const resources = commit && captureUntrusted(commit.resources);
	if (
		commit &&
		(!Array.isArray(resources) ||
			resources.length < 1 ||
			resources.length > DELEGATION_LIMITS.maxManagedUpdates ||
			!resources.every(validRef))
	)
		throw new DelegatedOutcomeUnavailableError();
	const witness = canonicalValueJson(decodedWitness);
	const epoch = await admit(gate);
	const sealedAt = commit ? await commit.seal() : await session.sealInstant();
	const bound = attemptGates.get(handle);
	if (
		(bound && bound !== gate) ||
		(isLeaseGate(gate) && (!gate.validAt(sealedAt) || !(await gate.admitted()))) ||
		!validInstant(sealedAt) ||
		sealedAt < startedAt ||
		sealedAt >= deadline
	)
		throw new DelegatedOutcomeUnavailableError();
	let receiptPayload = capturedReceipt;
	if (commit) {
		if (
			!capturedReceipt ||
			typeof capturedReceipt !== "object" ||
			Array.isArray(capturedReceipt) ||
			Object.hasOwn(capturedReceipt, "sealedAt") ||
			identity.profile === "check" ||
			!Array.isArray(resources)
		)
			throw new DelegatedOutcomeUnavailableError();
		receiptPayload = Object.freeze({
			...capturedReceipt,
			sealedAt: new Date(sealedAt).toISOString(),
		});
		const binding = Object.freeze({
			dispatchMode: "delegated" as const,
			representedSubject: identity.representedSubject,
			profile: identity.profile,
			delegatedLookupKey: identity.lookupKey,
			intentDigest: handle.intentDigest,
		});
		await commit.recordProtected(receiptPayload, binding);
		for (const resource of resources)
			await commit.appendDecision(
				createDecisionEvent({
					tenantId: identity.tenantId,
					actor: identity.actor,
					subject: identity.representedSubject,
					operation: identity.profile,
					resource,
					surface: "sharing.protectedWrite",
					guarantee: "strict",
					outcome: "allowed",
					code: "APPLIED",
					evaluatedAt: sealedAt,
					delegationChain: decodedWitness.chain.map(({ id, incarnation, revision }) => ({
						grantId: id,
						incarnation,
						revision,
					})),
				}),
			);
	}
	const receipt = canonicalValueJson(receiptPayload);
	const inserted = await session.insertOutcome(
		Object.freeze({
			lookupKey: identity.lookupKey,
			attempt: 0 as const,
			tenantId: identity.tenantId,
			actorType: identity.actor.type,
			actorId: identity.actor.id,
			subjectType: identity.representedSubject.type,
			subjectId: identity.representedSubject.id,
			mode: "delegated" as const,
			profile: identity.profile,
			intentDigest: handle.intentDigest,
			kind: "receipt" as const,
			authorityEpoch: epoch,
			receipt,
			witness,
			effectDeadline: deadline,
			recordedAt: sealedAt,
		}),
	);
	if (inserted !== true) throw new DelegatedOutcomeLostError();
	return Object.freeze({ sealedAt });
}

export type ResolvedOutcome =
	| { readonly status: "receipt"; readonly receipt: unknown }
	| { readonly status: "void" }
	| { readonly status: "conflict" }
	| { readonly status: "unknown" }
	| { readonly status: "unavailable" };

/**
 * `resolveDelegatedOutcome`: never executes the command and never re-authorizes it. The caller
 * must be the authenticated actor of the identity and currently tenant-eligible; anyone else gets
 * the same `unknown`. In one fresh adapter-owned transaction it returns the committed outcome,
 * `conflict` for another intent, or atomically inserts a terminal void. A void loser re-reads.
 */
export async function resolveDelegatedOutcome(input: {
	readonly trustedActor: ResourceRef;
	readonly identity: DelegatedOutcomeIdentity;
	readonly intent: unknown;
	readonly gate: RestoreEpochGate;
	/** Opens one fresh adapter-owned transaction; it must not be a caller's transaction. */
	readonly runFresh: <T>(work: (session: DelegatedOutcomeSession) => Promise<T>) => Promise<T>;
	/** Current tenant eligibility of the trusted actor, fenced in that transaction. */
	readonly eligible: (session: DelegatedOutcomeSession) => Promise<boolean>;
}): Promise<ResolvedOutcome> {
	let handle: DelegatedOutcomeHandle;
	let rawTrustedActor: ResourceRef;
	try {
		rawTrustedActor = input.trustedActor;
		handle = prepareDelegatedOutcome({ identity: input.identity, intent: input.intent });
	} catch {
		return Object.freeze({ status: "unknown" as const });
	}
	const { identity } = handle;
	const trustedActor = captureUntrusted(rawTrustedActor) as ResourceRef | undefined;
	if (
		!validRef(trustedActor) ||
		trustedActor.type !== identity.actor.type ||
		trustedActor.id !== identity.actor.id
	)
		return Object.freeze({ status: "unknown" as const });
	return resolveHandle(input, handle);
}

type ResolutionTransaction = Pick<
	Parameters<typeof resolveDelegatedOutcome>[0],
	"eligible" | "runFresh"
>;

export async function resolveOutcome(
	input: ResolutionTransaction & {
		readonly attempts: ReturnType<
			typeof import("./delegated-attempt.js").createDelegatedAttemptSealer
		>;
		readonly token: import("./delegated-attempt.js").DelegatedAttemptHandle;
		readonly tenantId: string;
		readonly actor: ResourceRef;
	},
): Promise<ResolvedOutcome> {
	const opened = await input.attempts.open(input.token, {
		tenantId: input.tenantId,
		actor: input.actor,
	});
	if (!opened) return { status: "unavailable" };
	return resolveHandle({ ...input, gate: opened.gate }, opened.handle);
}

async function resolveHandle(
	input: ResolutionTransaction & { readonly gate: RestoreEpochGate },
	handle: DelegatedOutcomeHandle,
): Promise<ResolvedOutcome> {
	try {
		const gate = input.gate;
		const runFresh = input.runFresh;
		const eligible = input.eligible;
		const epoch = await admit(gate);
		return await runFresh(async (session): Promise<ResolvedOutcome> => {
			if ((await eligible(session)) !== true) return Object.freeze({ status: "unknown" as const });
			return resolveInSession(session, handle, gate, epoch);
		});
	} catch {
		return Object.freeze({ status: "unavailable" as const });
	}
}

export async function resolveInSession(
	session: DelegatedOutcomeSession,
	handle: DelegatedOutcomeHandle,
	gate: RestoreEpochGate,
	epoch: string,
	proposed?: { readonly intent: unknown },
): Promise<ResolvedOutcome> {
	const { identity, intentDigest } = handle;
	const answer = (lookup: DecodedOutcome): ResolvedOutcome | undefined => {
		if (lookup.status === "conflict") return Object.freeze({ status: "conflict" as const });
		if (lookup.status === "found")
			return Object.freeze(
				lookup.kind === "receipt"
					? { status: "receipt" as const, receipt: lookup.receipt }
					: { status: "void" as const },
			);
		return undefined;
	};
	const read = async () => {
		const result = answer(await readPair(session, handle, gate, epoch));
		if (
			isLeaseGate(gate) &&
			(!(await gate.admitted()) || !gate.validAt(await session.sealInstant()))
		)
			throw new DelegatedOutcomeUnavailableError();
		return result;
	};
	const existing = await read();
	// Inspect both journals and revalidate the lease before disclosing a conflict.
	// A different proposed intent must never void an absent sealed attempt.
	if (proposed) {
		try {
			if (
				proposed.intent === null ||
				typeof proposed.intent !== "object" ||
				delegatedIntentDigest({ profile: identity.profile, intent: proposed.intent }) !==
					intentDigest
			)
				return { status: "conflict" };
		} catch {
			return { status: "conflict" };
		}
	}
	if (existing) return existing;
	const recordedAt = await session.sealInstant();
	if (
		!validInstant(recordedAt) ||
		(isLeaseGate(gate) && (!gate.validAt(recordedAt) || !(await gate.admitted())))
	)
		throw new DelegatedOutcomeUnavailableError();
	const inserted = await session.insertOutcome(
		Object.freeze({
			lookupKey: identity.lookupKey,
			attempt: 0 as const,
			tenantId: identity.tenantId,
			actorType: identity.actor.type,
			actorId: identity.actor.id,
			subjectType: identity.representedSubject.type,
			subjectId: identity.representedSubject.id,
			mode: "delegated" as const,
			profile: identity.profile,
			intentDigest,
			kind: "void" as const,
			authorityEpoch: epoch,
			receipt: null,
			witness: null,
			effectDeadline: null,
			recordedAt,
		}),
	);
	if (inserted === true) return Object.freeze({ status: "void" as const });
	// Lost the row: the winner is committed or this transaction will retry; re-read it.
	const winner = await read();
	if (!winner) throw new DelegatedOutcomeUnavailableError();
	return winner;
}
