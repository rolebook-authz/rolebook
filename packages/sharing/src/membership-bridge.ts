/**
 * The private membership bridge (protocol `rolebook/sharing/membership-bridge/1`). Internal:
 * reached only through `@rolebook/sharing/internal/transaction-runtime`, never the package root.
 *
 * Three parties take part, and only registration, one-time attachment and a version check cross a
 * package boundary:
 *
 * - A first-party SQL backend registers the ACTUAL adapter it built, once, with the exact dialect,
 *   executor, backend context, page identity, the indivisible capability version and its fixed
 *   eligibility fence (plus an optional fixed completion callback). It receives a backend-private
 *   handle whose `verify` is the one fixed site that hands an already scoped writer object to that
 *   fence, inside one verification frame per invocation and per scoped transaction, and whose
 *   `runLifecycle` is the one controlled entry for lifecycle operations.
 * - The tenancy kit mints a kit token, attaches it to every registered adapter it built (once) and
 *   to the matching static Sharing runtime (once). Attachment returns only `assertCurrent` and
 *   `poison`: never SQL, an owner, a lease or transaction control.
 * - Sharing installs one invocation scope (an `AsyncLocalStorage` frame) around every direct tenant
 *   operation of an attached runtime. The frame only transports expectations: generation pins,
 *   role-to-subject pins, the sealed participant plan of the current attempt and verified page
 *   scopes. Only the backend owner attests a transaction.
 *
 * Provenance is WeakMap membership of exact object identities: tokens are fresh frozen
 * null-prototype objects, never a global symbol, a spread or proxied copy, a structural shape or a
 * property of `SharingAdapter`. An organization (unattached) runtime never enters any of this.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import type { ResourceRef } from "@rolebook/core";
import { ownDataRecord, validOpaqueId } from "./commands.js";
import { AccessListingUnavailableError } from "./errors.js";
import type { MutationTransactionHooks } from "./mutation-transaction.js";
import { boundLifecycleParticipants } from "./mutations.js";
import { getStaticSharingShared, getStaticTransactionRuntime } from "./sharing.js";

/** The one protocol literal this module speaks. */
export const MEMBERSHIP_BRIDGE_PROTOCOL = "rolebook/sharing/membership-bridge/1" as const;
/** The literal that opens the bound tail of a cursor's associated data. */
export const MEMBERSHIP_CURSOR_DOMAIN = "rolebook/sharing/membership-cursor/v1" as const;
/** Read, strict-page, replay, writer, bounded-hook and lifecycle coverage: one indivisible version. */
export const MEMBERSHIP_BRIDGE_CAPABILITIES = Object.freeze([
	"read",
	"strict-page",
	"replay",
	"writer",
	"bounded-hook",
	"lifecycle",
] as const);
/** Distinct positive subjects one atomic verification may carry. */
export const MAX_BOUND_PARTICIPANTS = 64;
/** The largest signed int8. */
const MAX_INT8 = 9_223_372_036_854_775_807n;
const COUNTER = /^(?:0|[1-9][0-9]{0,18})$/;
const GENERATION = /^[1-9][0-9]{0,18}$/;

const opaque: unique symbol = Symbol("rolebook.sharing.membership-bridge");

/** A kit's attachment capability: an identity only, minted by `createKitToken`. */
export type MembershipKitToken = { readonly [opaque]: "kit" };
/** One direct tenant operation of an attached runtime. */
export type MembershipInvocation = { readonly [opaque]: "invocation" };
/** One verified bound scope: deployment, restore epoch, tenant counter and one subject generation. */
export type MembershipScope = { readonly [opaque]: "scope" };
/** The bound tail of one cursor's associated data, built only from verified scopes. */
export type MembershipCursorBinding = { readonly [opaque]: "cursor-binding" };
/** One call of `verify`: a fresh identity the fence must present to `assertCurrent`. */
export type MembershipVerificationFrame = { readonly [opaque]: "verification-frame" };

export type MembershipBridgeErrorCode =
	| "INVALID_OPTIONS"
	| "NOT_ATTACHED"
	| "NO_INVOCATION"
	| "STALE_FRAME"
	| "CONCURRENT_VERIFICATION"
	| "POISONED"
	| "PIN_MISMATCH"
	| "UNSUPPORTED_ROUTE"
	| "EVIDENCE_MISSING";

/**
 * A structural or bridge refusal. It is never converted into a denial, an empty page or `false`:
 * it propagates through the operation's typed boundary.
 */
export class MembershipBridgeError extends Error {
	readonly code: MembershipBridgeErrorCode;

	constructor(code: MembershipBridgeErrorCode, message: string = code) {
		super(`membership bridge: ${message}`);
		this.name = "MembershipBridgeError";
		this.code = code;
	}
}

export type MembershipDialect = "postgres" | "sqlite";
export type MembershipPhase = "read" | "write" | "completion" | "replay" | "lifecycle";
export type MembershipRole =
	| "actor"
	| "target"
	| "issuer"
	| "recipient"
	| "acceptor"
	| "creator"
	| "owner"
	| "formerOwner"
	| "destination"
	| "inspector"
	| "subject"
	| "removedMember";

const PHASES: ReadonlySet<unknown> = new Set([
	"read",
	"write",
	"completion",
	"replay",
	"lifecycle",
]);
const ROLES: ReadonlySet<unknown> = new Set([
	"actor",
	"target",
	"issuer",
	"recipient",
	"acceptor",
	"creator",
	"owner",
	"formerOwner",
	"destination",
	"inspector",
	"subject",
	"removedMember",
]);

/** One role-labelled participant. `positive: false` is an exact inactive witness, never authority. */
export interface MembershipParticipant {
	readonly role: MembershipRole;
	readonly subject: ResourceRef;
	readonly positive: boolean;
	/** When present, it must be the invocation's own tenant: a bound plan never spans tenants. */
	readonly tenantId?: string;
}

interface JournalRequest {
	readonly idempotencyKey?: string;
	readonly idempotencyFingerprint?: string;
	readonly expectedResourceVersion?: string;
	readonly expectedSharingRevision?: string;
}

const JOURNAL_KEYS = [
	"idempotencyKey",
	"idempotencyFingerprint",
	"expectedResourceVersion",
	"expectedSharingRevision",
] as const;

/** The sealed participant plan of one attempt, as the fence receives it. */
export interface MembershipPlan extends JournalRequest {
	readonly resource?: ResourceRef;
	readonly lifecycleOperation?: "initialize" | "delete" | "move";
	readonly resultingSharingRevision?: string;
	readonly incarnationId?: string;
	readonly eventId?: string;
	readonly sameOwnerNoop?: boolean;
	readonly operation: string;
	readonly tenantId: string;
	readonly participants: readonly MembershipParticipant[];
	/** Present when an existing invitation's immutable parties are discovered under R. */
	readonly invitationId?: string;
}

/** The kit's fixed fence: the adapter's eligibility callback, invoked only at `verify`. */
export type MembershipFence = (
	scopedTransaction: object,
	invocation: MembershipInvocation,
	phase: MembershipPhase,
	plan: MembershipPlan,
	frame: MembershipVerificationFrame,
	// oxlint-disable-next-line typescript/no-invalid-void-type -- Accept existing Promise<void> fences and explicit success.
) => Promise<void | true>;

/** The frozen metadata the kit's dispatch sees when an invocation starts. */
export interface MembershipDispatchRequest extends JournalRequest {
	/** A direct tenant operation of the attached runtime, or a controlled lifecycle operation. */
	readonly kind: "direct" | "lifecycle";
	readonly operation: string;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	/** The resource a command or lifecycle operation names, when it names one. */
	readonly resource?: ResourceRef;
	/** The captured command kind of `execute`, `lookupExecution` and `previewCommand`. */
	readonly commandKind?: string;
	/** Lifecycle only: the owner, the other required subjects and a same-tenant move destination. */
	readonly lifecycle?: {
		readonly owner: ResourceRef;
		readonly required: readonly ResourceRef[];
		readonly destinationTenantId?: string;
	};
	/** The opening participant vector, when the operation knows one before any read. */
	readonly participants?: readonly MembershipParticipant[];
}

/** What the kit learns when a bound invocation starts: the token and frozen metadata only. */
export interface MembershipDispatch {
	readonly begin: (
		invocation: MembershipInvocation,
		request: MembershipDispatchRequest,
	) => void | Promise<void>;
}

interface LifecycleRequestBase extends JournalRequest {
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly owner: ResourceRef;
	/** Every other subject the operation requires to be eligible. */
	readonly required?: readonly ResourceRef[];
	readonly resource?: { readonly type: string; readonly id: string };
}

/**
 * One controlled lifecycle operation of a registered adapter. A move stays inside its tenant: a
 * different `destinationTenantId` is refused before the kit's dispatch is called.
 */
export type MembershipLifecycleRequest =
	| (LifecycleRequestBase & { readonly operation: "initialize" | "delete" })
	| (LifecycleRequestBase & {
			readonly operation: "move";
			readonly destinationTenantId?: string;
	  });

export interface MembershipAdapterRegistration {
	readonly protocol: typeof MEMBERSHIP_BRIDGE_PROTOCOL;
	readonly dialect: MembershipDialect;
	readonly executor: object;
	readonly context: object;
	readonly pageIdentity: object;
	readonly capabilities: readonly string[];
	readonly eligibility: MembershipFence;
	readonly completion?: (...args: never[]) => unknown;
}

/** Backend-private: returned once by `registerAdapter`, never handed to a host. */
export interface MembershipBackendHandle {
	/** Whether a kit attached to this adapter. */
	bound(): boolean;
	/** The live invocation of the attached kit in this async context, if any. */
	invocation(): MembershipInvocation | undefined;
	/**
	 * The one fixed site: one frame per invocation and per scoped transaction around one call of
	 * the captured fence. Any failure poisons `scopedTransaction`.
	 */
	verify(scopedTransaction: object, phase: MembershipPhase, plan?: MembershipPlan): Promise<void>;
	/** The sticky first failure recorded for this scoped transaction, if any. */
	poisoned(scopedTransaction: object): { readonly error: unknown } | undefined;
	/**
	 * The controlled lifecycle entry: a fresh invocation with immutable initial pins (actor, owner,
	 * required subjects) whose sealed plan the backend's `verify` then hands to the fence.
	 */
	runLifecycle<T>(
		request: MembershipLifecycleRequest,
		run: (invocation: MembershipInvocation) => Promise<T>,
	): Promise<T>;
}

export interface MembershipAttachment {
	readonly protocol: typeof MEMBERSHIP_BRIDGE_PROTOCOL;
	readonly dialect: MembershipDialect;
	readonly executor: object;
	/** The backend context the adapter registered with. */
	readonly context: object;
	/** The page identity the adapter registered with. */
	readonly pageIdentity: object;
	readonly identity: object;
	readonly fence: MembershipFence;
	readonly kitToken: MembershipKitToken;
	readonly dispatch: MembershipDispatch;
}

export interface MembershipAttached {
	assertCurrent(
		scopedTransaction: object,
		invocation: MembershipInvocation,
		phase: string,
		frame: MembershipVerificationFrame,
	): void;
	poison(scopedTransaction: object, error: unknown): void;
}

export interface MembershipScopeInput {
	readonly tenantId: string;
	readonly subject: ResourceRef;
	readonly deploymentId: string;
	readonly restoreEpoch: string;
	/** Canonical non-negative int8 decimal. */
	readonly tenantCounter: string;
	/** Canonical positive int8 decimal. */
	readonly generation: string;
	/** Veto only, and mandatory: run after the page transaction completed, with no page data. */
	readonly releaseCheck: () => boolean | Promise<boolean>;
}

export type MembershipCursorKind = "accessible" | "access" | "subject-access" | "audit";

interface KitRecord {
	readonly token: MembershipKitToken;
	identity?: object;
	dispatch?: MembershipDispatch;
	runtime?: object;
}

interface Frame {
	readonly record: AdapterRecord;
	readonly state: InvocationState;
	readonly scopedTransaction: object;
	readonly invocation: MembershipInvocation;
	readonly phase: MembershipPhase;
	readonly nonce: object;
	readonly token: MembershipVerificationFrame;
	live: boolean;
}

/** A completed attested verification of one scoped transaction. */
interface Proof {
	readonly invocation: MembershipInvocation;
	readonly attempt: number;
	readonly nonce: object;
	readonly plan: MembershipPlan;
}

interface AdapterRecord {
	readonly adapter: object;
	readonly dialect: MembershipDialect;
	readonly executor: object;
	readonly context: object;
	readonly pageIdentity: object;
	readonly eligibility: MembershipFence;
	readonly completion: ((...args: never[]) => unknown) | undefined;
	kit?: KitRecord;
	/** The live frame of each scoped transaction. */
	readonly activeFrames: WeakMap<object, Frame>;
	/** The write verification of each scoped transaction, with the exact plan it handed over. */
	readonly verifiedWrites: WeakMap<object, Proof>;
	readonly verifiedLifecycles: WeakMap<object, Proof>;
	/** The replay verification of each scoped transaction. */
	readonly verifiedReplays: WeakMap<object, Proof>;
	readonly verifiedCompletions: WeakMap<object, Proof>;
	readonly verifiedNoops: WeakMap<object, Proof>;
}

interface EstablishedOutcomes {
	/** Confirmation survives a replacement write until the adapter proofs are cleared. */
	noopConfirmed?: boolean;
	replay?: MembershipPlan;
	completion?: MembershipPlan;
}

interface InvocationState {
	readonly token: MembershipInvocation;
	readonly kit: KitRecord;
	readonly operation: string;
	readonly commandKind?: string;
	requireReceiptInvitation: boolean;
	/** Only command preflight and lookup may discover additional parties on a receipt. */
	openingCommand: boolean;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	active: boolean;
	failure?: MembershipBridgeError;
	/** Deployment, epoch, counter and generation pins: insert-once. */
	readonly pins: Map<string, string>;
	/** Role-to-subject pins and the invitation pin: insert-once across attempts and brackets. */
	readonly rolePins: Map<string, string>;
	readonly scopes: Map<string, MembershipScope>;
	plan: MembershipPlan | undefined;
	/** Counts `beginBoundAttempt`; a proof of an earlier attempt is never current. */
	attempt: number;
	/** The one frame this invocation may have pending. */
	pending: Frame | undefined;
	/** Outcomes constrain the entire adapter call, even when a transaction proof is superseded. */
	readonly outcomes: Map<object, EstablishedOutcomes>;
	/** The write, lifecycle, completion, no-op and replay attestations of this attempt, per adapter. */
	readonly proofs: Map<
		object,
		Map<
			"write" | "lifecycle" | "replay" | "completion" | "noop",
			{ readonly tx: object; readonly proof: Proof }
		>
	>;
}

interface ScopeState extends Omit<MembershipScopeInput, "releaseCheck"> {
	readonly invocation: MembershipInvocation;
	readonly releaseCheck: () => boolean | Promise<boolean>;
}

interface BindingState {
	readonly kind: MembershipCursorKind;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly target: ResourceRef | undefined;
	readonly tail: readonly string[];
}

const kits = new WeakMap<object, KitRecord>();
const adapters = new WeakMap<object, AdapterRecord>();
const runtimes = new WeakMap<object, KitRecord>();
const invocations = new WeakMap<object, InvocationState>();
const scopes = new WeakMap<object, ScopeState>();
const pages = new WeakMap<object, MembershipScope>();
const auditPages = new WeakMap<
	object,
	{ readonly scope: MembershipScope; readonly incarnationId: string }
>();
const bindings = new WeakMap<object, BindingState>();
const frames = new WeakMap<object, Frame>();
// Scoped transaction identity is global, even when two adapters share a writer.
const activeTransactions = new WeakMap<object, Frame>();
const poisonedTransactions = new WeakMap<object, unknown>();
const approvedHooks = new WeakMap<
	object,
	{ readonly kit: KitRecord; readonly captured: MutationTransactionHooks }
>();
const context = new AsyncLocalStorage<MembershipInvocation | undefined>();

/** A fresh frozen null-prototype identity. */
function token<T>(): T {
	return Object.freeze(Object.create(null)) as T;
}

function invalid(message: string): never {
	throw new MembershipBridgeError("INVALID_OPTIONS", message);
}

/** Own enumerable data properties of a plain, unproxied object, exactly the expected keys. */
function exactRecord(value: unknown, keys: readonly string[], optional: readonly string[] = []) {
	if (value === null || typeof value !== "object" || types.isProxy(value)) return undefined;
	const record = ownDataRecord(value);
	if (!record) return undefined;
	const present = Object.keys(record);
	if (keys.some((key) => !Object.hasOwn(record, key))) return undefined;
	if (present.some((key) => !keys.includes(key) && !optional.includes(key))) return undefined;
	return record;
}

function plainObject(value: unknown): value is object {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		!types.isProxy(value)
	);
}

/** An unproxied array whose every index is an own data element: never sparse, never a getter. */
function denseArray(value: unknown): readonly unknown[] | undefined {
	if (types.isProxy(value) || !Array.isArray(value)) return undefined;
	const elements: unknown[] = [];
	for (let index = 0; index < value.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (!descriptor || !("value" in descriptor)) return undefined;
		elements.push(descriptor.value);
	}
	return elements;
}

/** An exact `{ type, id }` of opaque IDs, copied and frozen. */
function refOf(value: unknown): ResourceRef | undefined {
	const record = exactRecord(value, ["type", "id"]);
	return record && validOpaqueId(record.type) && validOpaqueId(record.id)
		? Object.freeze({ type: record.type, id: record.id })
		: undefined;
}

/** Mint the identity a kit attaches with. Only the kit that minted it holds it. */
export function createKitToken(): MembershipKitToken {
	const kitToken = token<MembershipKitToken>();
	kits.set(kitToken, { token: kitToken });
	return kitToken;
}

/**
 * Register the actual adapter, write-once, with everything its construction captured. Returns the
 * backend-private handle. Organization adapters never call this and keep their exact behavior.
 */
export function registerAdapter(
	adapter: object,
	registration: MembershipAdapterRegistration,
): MembershipBackendHandle {
	if (!plainObject(adapter) || adapters.has(adapter))
		invalid("an adapter registers once, by its own identity");
	const input = exactRecord(
		registration,
		["protocol", "dialect", "executor", "context", "pageIdentity", "capabilities", "eligibility"],
		["completion"],
	);
	const capabilities = denseArray(input?.capabilities);
	if (
		!input ||
		input.protocol !== MEMBERSHIP_BRIDGE_PROTOCOL ||
		(input.dialect !== "postgres" && input.dialect !== "sqlite") ||
		!plainObject(input.executor) ||
		!plainObject(input.context) ||
		!plainObject(input.pageIdentity) ||
		typeof input.eligibility !== "function" ||
		(input.completion !== undefined && typeof input.completion !== "function") ||
		!capabilities ||
		capabilities.length !== MEMBERSHIP_BRIDGE_CAPABILITIES.length ||
		MEMBERSHIP_BRIDGE_CAPABILITIES.some((capability) => !capabilities.includes(capability))
	)
		invalid("registration must carry the exact protocol, dialect, owner and capability version");
	const record: AdapterRecord = {
		adapter,
		dialect: input.dialect,
		executor: input.executor as object,
		context: input.context as object,
		pageIdentity: input.pageIdentity as object,
		eligibility: input.eligibility as MembershipFence,
		completion: input.completion as AdapterRecord["completion"],
		activeFrames: new WeakMap(),
		verifiedWrites: new WeakMap(),
		verifiedLifecycles: new WeakMap(),
		verifiedReplays: new WeakMap(),
		verifiedCompletions: new WeakMap(),
		verifiedNoops: new WeakMap(),
	};
	adapters.set(adapter, record);
	return Object.freeze(
		Object.assign(Object.create(null), {
			bound: () => record.kit !== undefined,
			invocation: () => {
				const state = live();
				return state && state.kit === record.kit ? state.token : undefined;
			},
			verify: (scopedTransaction: object, phase: MembershipPhase, plan?: MembershipPlan) =>
				verify(record, scopedTransaction, phase, plan),
			poisoned: (scopedTransaction: object) =>
				poisonedTransactions.has(scopedTransaction)
					? Object.freeze({ error: poisonedTransactions.get(scopedTransaction) })
					: undefined,
			runLifecycle: <T>(
				request: MembershipLifecycleRequest,
				run: (invocation: MembershipInvocation) => Promise<T>,
			) => runLifecycle(record, request, run),
		}),
	) as MembershipBackendHandle;
}

/** First failure wins; a later failure never replaces it. */
function poisonScope(scopedTransaction: object, error: unknown): void {
	if (!poisonedTransactions.has(scopedTransaction))
		poisonedTransactions.set(scopedTransaction, error ?? new MembershipBridgeError("POISONED"));
}

/** Poison a scoped transaction and forget every attestation it carried. */
function failScope(record: AdapterRecord, scopedTransaction: object, error: unknown): void {
	poisonScope(scopedTransaction, error);
	record.verifiedNoops.delete(scopedTransaction);
	record.verifiedWrites.delete(scopedTransaction);
	record.verifiedLifecycles.delete(scopedTransaction);
	record.verifiedReplays.delete(scopedTransaction);
	record.verifiedCompletions.delete(scopedTransaction);
}

async function verify(
	record: AdapterRecord,
	scopedTransaction: object,
	phase: MembershipPhase,
	plan: MembershipPlan | undefined,
): Promise<void> {
	if (!plainObject(scopedTransaction)) invalid("verification needs the scoped transaction");
	let frame: Frame | undefined;
	try {
		if (!record.kit) throw new MembershipBridgeError("NOT_ATTACHED");
		if (poisonedTransactions.has(scopedTransaction))
			throw poisonedTransactions.get(scopedTransaction);
		const sharedTx = activeTransactions.get(scopedTransaction);
		const sibling = live()?.pending;
		const shared = record.activeFrames.get(scopedTransaction);
		if (sibling || shared || sharedTx) {
			// A reentrant or sibling use within this invocation, or a second user of one scoped
			// transaction: every attempt involved fails, nothing is verified.
			const error = new MembershipBridgeError("CONCURRENT_VERIFICATION");
			for (const conflicting of [sibling, shared, sharedTx]) {
				if (!conflicting) continue;
				failScope(conflicting.record, conflicting.scopedTransaction, error);
				conflicting.record.activeFrames.delete(conflicting.scopedTransaction);
				activeTransactions.delete(conflicting.scopedTransaction);
			}
			throw error;
		}
		const state = requireInvocation(record.kit);
		const attempt = state.attempt;
		if (!PHASES.has(phase)) throw new MembershipBridgeError("EVIDENCE_MISSING", "phase");
		const established = state.outcomes.get(record.adapter);
		let attested = state.proofs.get(record.adapter);
		if (
			phase === "replay" &&
			(attested?.has("noop") ||
				record.verifiedNoops.has(scopedTransaction) ||
				attested?.has("completion") ||
				record.verifiedCompletions.has(scopedTransaction) ||
				established?.completion !== undefined ||
				established?.noopConfirmed === true)
		)
			throw new MembershipBridgeError("EVIDENCE_MISSING", "conflicting replay");
		const previousPlan =
			phase === "replay" || phase === "completion" ? established?.[phase] : undefined;
		const sealed =
			plan === undefined
				? (previousPlan ?? state.plan ?? actorPlan(state))
				: sealOrCheckPlan(state, plan, phase, previousPlan);

		if (phase === "completion")
			checkCompletion(record, state, scopedTransaction, sealed, plan !== undefined);

		const nonce = token<object>();
		const frameToken = token<MembershipVerificationFrame>();
		frame = {
			record,
			state,
			scopedTransaction,
			invocation: state.token,
			phase,
			nonce,
			token: frameToken,
			live: true,
		};
		frames.set(frameToken, frame);
		state.pending = frame;
		record.activeFrames.set(scopedTransaction, frame);
		activeTransactions.set(scopedTransaction, frame);
		const result: unknown = await record.eligibility(
			scopedTransaction,
			state.token,
			phase,
			sealed,
			frameToken,
		);
		if (result !== undefined && result !== true)
			throw new MembershipBridgeError("EVIDENCE_MISSING", "fence refused");
		// Compared again on return: the same frame, the same nonce, a live invocation, no poison.
		if (
			state.pending !== frame ||
			activeTransactions.get(scopedTransaction) !== frame ||
			record.activeFrames.get(scopedTransaction) !== frame ||
			frame.nonce !== nonce ||
			state.attempt !== attempt ||
			!state.active ||
			state.failure
		)
			throw new MembershipBridgeError("STALE_FRAME");
		if (poisonedTransactions.has(scopedTransaction))
			throw poisonedTransactions.get(scopedTransaction);
		// An issue probe can miss. Only an explicit receipt ID can attest a hit, never the candidate.
		if (
			phase === "replay" &&
			requiresReceiptInvitation(state, sealed) &&
			((plan === undefined && !previousPlan) || sealed.invitationId === undefined)
		)
			return;
		if (phase !== "read") {
			const proof: Proof = Object.freeze({
				invocation: state.token,
				attempt,
				nonce,
				plan: sealed,
			});
			if (!attested) state.proofs.set(record.adapter, (attested = new Map()));
			const previous = attested.get(phase);
			if (previous) deleteProof(record, previous.tx, previous.proof);
			if (phase === "write") {
				// The prior no-op shares its write proof, already removed by deleteProof.
				attested.delete("noop");
				const completion = attested.get("completion");
				if (completion) deleteProof(record, completion.tx, completion.proof);
				attested.delete("completion");
			}
			if (
				phase === "completion" ||
				(phase === "replay" && RECEIPT_KEYS.some((key) => sealed[key] !== undefined))
			) {
				const outcomes = established ?? {};
				outcomes[phase] = sealed;
				state.outcomes.set(record.adapter, outcomes);
			}
			const proofs = {
				write: record.verifiedWrites,
				lifecycle: record.verifiedLifecycles,
				completion: record.verifiedCompletions,
				replay: record.verifiedReplays,
			};
			proofs[phase].set(scopedTransaction, proof);
			attested.set(phase, { tx: scopedTransaction, proof });
		}
	} catch (error) {
		failScope(record, scopedTransaction, error);
		throw poisonedTransactions.get(scopedTransaction);
	} finally {
		if (frame) {
			frame.live = false;
			frames.delete(frame.token);
			if (frame.state.pending === frame) frame.state.pending = undefined;
			if (activeTransactions.get(scopedTransaction) === frame)
				activeTransactions.delete(scopedTransaction);
			if (record.activeFrames.get(scopedTransaction) === frame)
				record.activeFrames.delete(scopedTransaction);
		}
	}
}

/**
 * Attach a kit to one registered adapter, once. Every captured identity must match exactly: the
 * protocol, dialect, executor, backend context, page identity and fence the adapter was
 * constructed with, and the kit's identity and dispatch across all of its attachments.
 */
export function attachAdapter(
	adapter: object,
	attachment: MembershipAttachment,
): MembershipAttached {
	const record = plainObject(adapter) ? adapters.get(adapter) : undefined;
	if (!record) invalid("the adapter is not a registered membership adapter");
	if (record.kit) invalid("the adapter is already attached");
	const input = exactRecord(attachment, [
		"protocol",
		"dialect",
		"executor",
		"context",
		"pageIdentity",
		"identity",
		"fence",
		"kitToken",
		"dispatch",
	]);
	const kit = input && plainObject(input.kitToken) ? kits.get(input.kitToken) : undefined;
	const dispatch = exactRecord(input?.dispatch, ["begin"]);
	if (
		!input ||
		!kit ||
		input.protocol !== MEMBERSHIP_BRIDGE_PROTOCOL ||
		input.dialect !== record.dialect ||
		input.executor !== record.executor ||
		input.context !== record.context ||
		input.pageIdentity !== record.pageIdentity ||
		input.fence !== record.eligibility ||
		!plainObject(input.identity) ||
		!dispatch ||
		typeof dispatch.begin !== "function" ||
		(kit.identity !== undefined && kit.identity !== input.identity) ||
		(kit.dispatch !== undefined && kit.dispatch !== input.dispatch)
	)
		invalid("the attachment does not match the registered adapter or kit");
	kit.identity = input.identity as object;
	kit.dispatch = input.dispatch as MembershipDispatch;
	record.kit = kit;
	return Object.freeze(
		Object.assign(Object.create(null), {
			assertCurrent(
				scopedTransaction: object,
				invocation: MembershipInvocation,
				phase: string,
				frameToken: MembershipVerificationFrame,
			) {
				if (!plainObject(scopedTransaction)) invalid("assertCurrent needs the scoped transaction");
				const frame = plainObject(frameToken) ? frames.get(frameToken) : undefined;
				const state = plainObject(invocation) ? invocations.get(invocation) : undefined;
				if (
					!frame?.live ||
					frame.record !== record ||
					frame.scopedTransaction !== scopedTransaction ||
					frame.invocation !== invocation ||
					frame.phase !== phase ||
					activeTransactions.get(scopedTransaction) !== frame ||
					record.activeFrames.get(scopedTransaction) !== frame ||
					state?.pending !== frame ||
					!state.active ||
					state.failure ||
					context.getStore() !== invocation ||
					poisonedTransactions.has(scopedTransaction)
				) {
					const error = new MembershipBridgeError("STALE_FRAME");
					failScope(record, scopedTransaction, error);
					throw error;
				}
			},
			poison(scopedTransaction: object, error: unknown) {
				if (!plainObject(scopedTransaction)) invalid("poison needs the scoped transaction");
				failScope(record, scopedTransaction, error);
			},
		}),
	) as MembershipAttached;
}

/** Whether an adapter advertises a route the bound flat profile never takes. */
function advertisesUnboundRoute(adapter: object): boolean {
	const fields = adapter as Record<string, unknown>;
	const advertised = fields.capabilities;
	const names =
		typeof advertised === "string"
			? [advertised]
			: Array.isArray(advertised)
				? advertised
				: advertised !== null && typeof advertised === "object"
					? Object.keys(advertised)
					: [];
	return (
		names.some(
			(name) =>
				name === "groupGraph" ||
				name === "group-graph" ||
				name === "delegated" ||
				name === "delegation" ||
				name === "enrolled",
		) ||
		fields.groupGraph !== undefined ||
		fields.delegation !== undefined ||
		fields.delegated !== undefined ||
		fields.governanceGate !== undefined ||
		fields.governanceBinding !== undefined
	);
}

/**
 * Attach a kit to the static Sharing runtime it serves, once. Every resource adapter must already
 * be attached to the same kit and take the flat route only: inheritance, governance, group-graph,
 * delegated and enrolled routes, and versioned runtimes, are refused.
 */
export function attachSharingRuntime(
	sharing: object,
	input: { readonly kitToken: MembershipKitToken; readonly identity: object },
): void {
	const captured = exactRecord(input, ["kitToken", "identity"]);
	const runtime = plainObject(sharing) ? getStaticTransactionRuntime(sharing) : undefined;
	const kit = captured && plainObject(captured.kitToken) ? kits.get(captured.kitToken) : undefined;
	if (!runtime || !kit || kit.runtime !== undefined || runtimes.has(runtime.access.callbacks))
		invalid("a kit attaches once to one static Sharing runtime");
	if (
		kit.identity === undefined ||
		captured?.identity !== kit.identity ||
		runtime.access.callbacks.identity !== kit.identity ||
		getStaticSharingShared(sharing)?.governance !== undefined
	)
		invalid("the runtime identity or governance does not match the kit");
	const configurations = Object.values(runtime.access.resources);
	for (const configuration of configurations) {
		if (
			adapters.get(configuration.adapter)?.kit !== kit ||
			configuration.inheritance === "ancestors" ||
			advertisesUnboundRoute(configuration.adapter)
		)
			invalid("every resource must use an attached flat adapter of this kit");
	}
	kit.runtime = sharing;
	runtimes.set(runtime.access.callbacks, kit);
}

/** Whether `access` belongs to an attached runtime. */
export function isBoundAccess(access: { readonly callbacks: object }): boolean {
	return runtimes.has(access.callbacks);
}

/** The live invocation of this async context, if any. */
function live(): InvocationState | undefined {
	const current = context.getStore();
	const state = current === undefined ? undefined : invocations.get(current);
	return state?.active ? state : undefined;
}

function requireInvocation(kit: KitRecord): InvocationState {
	const state = live();
	if (!state || state.kit !== kit) throw new MembershipBridgeError("NO_INVOCATION");
	if (state.failure) throw state.failure;
	return state;
}

/** Whether a bound invocation is live here: a cursor without bound evidence then fails closed. */
export function boundInvocationActive(): boolean {
	return live() !== undefined;
}

/** Open one invocation of `kit`, let its dispatch see the token, run `call`, then invalidate it. */
function startInvocation<T>(
	kit: KitRecord,
	request: MembershipDispatchRequest,
	plan: MembershipPlan | undefined,
	call: (invocation: MembershipInvocation) => Promise<T>,
): Promise<T> {
	const invocation = token<MembershipInvocation>();
	const state: InvocationState = {
		token: invocation,
		kit,
		operation: request.operation,
		...(request.commandKind === undefined ? {} : { commandKind: request.commandKind }),
		requireReceiptInvitation: request.commandKind === "issueInvitation",
		openingCommand: false,
		tenantId: request.tenantId,
		actor: request.actor,
		active: true,
		pins: new Map(),
		rolePins: new Map(),
		scopes: new Map(),
		plan: undefined,
		attempt: 0,
		pending: undefined,
		proofs: new Map(),
		outcomes: new Map(),
	};
	pinPlan(state, {
		...actorPlan(state),
		...(request.resource === undefined ? {} : { resource: request.resource }),
		...journalFields(request),
	});
	if (!plan && request.participants)
		pinPlan(state, {
			operation: request.operation,
			tenantId: request.tenantId,
			participants: request.participants,
		});
	if (plan !== undefined) {
		pinPlan(state, plan);
		state.plan = plan;
	}
	invocations.set(invocation, state);
	return context.run(invocation, async () => {
		try {
			await (kit.dispatch as MembershipDispatch).begin(invocation, request);
			const result = await call(invocation);
			if (state.pending) {
				state.failure ??= new MembershipBridgeError("STALE_FRAME");
				throw state.failure;
			}
			return result;
		} finally {
			if (state.pending) {
				const { record, scopedTransaction } = state.pending;
				failScope(
					record,
					scopedTransaction,
					state.failure ?? new MembershipBridgeError("STALE_FRAME"),
				);
			}
			state.active = false;
			clearAllProofs(state);
		}
	});
}

/** Freeze an opening participant vector for the dispatch metadata. */
function frozenParticipants(
	participants: readonly MembershipParticipant[],
): readonly MembershipParticipant[] {
	return Object.freeze(
		participants.map((entry) =>
			Object.freeze({
				role: entry.role,
				subject: Object.freeze({ type: entry.subject.type, id: entry.subject.id }),
				positive: entry.positive === true,
			}),
		),
	);
}

/** Organization facades must never inherit a caller's membership invocation. */
export function runOutsideBound<T>(call: () => T): T {
	return context.getStore() === undefined ? call() : context.run(undefined, call);
}

/**
 * Run one direct tenant operation. An unattached runtime calls `operation` unchanged, outside any
 * enclosing bound invocation. An attached one opens a fresh invocation, lets the kit's dispatch see
 * its token and frozen metadata, and invalidates it when the operation settles, so a detached
 * continuation finds nothing live.
 */
export function runBound<T>(
	access: { readonly callbacks: object },
	operation: string,
	tenant: { readonly tenantId: string; readonly actor: ResourceRef },
	call: () => Promise<T>,
	metadata: JournalRequest & {
		readonly resource?: ResourceRef;
		readonly commandKind?: string;
		readonly participants?: readonly MembershipParticipant[];
	} = {},
): Promise<T> {
	const kit = runtimes.get(access.callbacks);
	if (!kit) return runOutsideBound(call);
	const actor = Object.freeze({ type: tenant.actor.type, id: tenant.actor.id });
	return startInvocation(
		kit,
		Object.freeze({
			kind: "direct" as const,
			operation,
			tenantId: tenant.tenantId,
			actor,
			...(metadata.resource === undefined
				? {}
				: {
						resource: Object.freeze({ type: metadata.resource.type, id: metadata.resource.id }),
					}),
			...journalFields(metadata),
			...(metadata.commandKind === undefined ? {} : { commandKind: metadata.commandKind }),
			...(metadata.participants === undefined
				? {}
				: { participants: frozenParticipants(metadata.participants) }),
		}),
		undefined,
		() => call(),
	);
}

function journalFields(source: JournalRequest): JournalRequest {
	const {
		idempotencyKey,
		idempotencyFingerprint,
		expectedResourceVersion,
		expectedSharingRevision,
	} = source;
	return {
		...(idempotencyKey === undefined ? {} : { idempotencyKey }),
		...(idempotencyFingerprint === undefined ? {} : { idempotencyFingerprint }),
		...(expectedResourceVersion === undefined ? {} : { expectedResourceVersion }),
		...(expectedSharingRevision === undefined ? {} : { expectedSharingRevision }),
	};
}

/** Bound command preconditions and journal revisions use the same decimal int8 encoding. */
export function validBoundSharingRevision(value: unknown): boolean {
	return canonical(value, COUNTER);
}

/** Input is an exact, null-prototype data copy. An own undefined is never an omitted field. */
function validJournal(data: Readonly<Record<string, unknown>>): boolean {
	return !(
		("idempotencyKey" in data && !validOpaqueId(data.idempotencyKey)) ||
		("idempotencyFingerprint" in data &&
			(typeof data.idempotencyFingerprint !== "string" || !data.idempotencyFingerprint)) ||
		("expectedResourceVersion" in data &&
			(typeof data.expectedResourceVersion !== "string" || !data.expectedResourceVersion)) ||
		("expectedSharingRevision" in data && !validBoundSharingRevision(data.expectedSharingRevision))
	);
}

/**
 * The controlled lifecycle entry of one registered adapter. Everything is validated, and a
 * cross-tenant move refused, before the kit's dispatch is called; nested lifecycle operations are
 * refused.
 */
async function runLifecycle<T>(
	record: AdapterRecord,
	request: MembershipLifecycleRequest,
	run: (invocation: MembershipInvocation) => Promise<T>,
): Promise<T> {
	const kit = record.kit;
	if (!kit) throw new MembershipBridgeError("NOT_ATTACHED");
	if (live() !== undefined) throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "nestedLifecycle");
	const input = exactRecord(
		request,
		["operation", "tenantId", "actor", "owner"],
		["required", "resource", "destinationTenantId", ...JOURNAL_KEYS],
	);
	const operation = input?.operation;
	if (
		!input ||
		(operation !== "initialize" && operation !== "delete" && operation !== "move") ||
		!validOpaqueId(input.tenantId) ||
		typeof run !== "function"
	)
		invalid("a lifecycle request names its operation, tenant, actor and owner");
	if (
		!validJournal(input) ||
		(operation === "initialize" &&
			(input.idempotencyKey !== undefined ||
				input.idempotencyFingerprint !== undefined ||
				input.expectedSharingRevision !== undefined))
	)
		invalid("invalid lifecycle journal");
	const tenantId = input.tenantId as string;
	const actor = refOf(input.actor);
	const owner = refOf(input.owner);
	const listed = input.required === undefined ? [] : denseArray(input.required);
	const required = listed?.map(refOf);
	const resource = input.resource === undefined ? undefined : refOf(input.resource);
	if (
		!actor ||
		!owner ||
		!required ||
		required.some((subject) => subject === undefined) ||
		(input.resource !== undefined && !resource)
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "malformed lifecycle participant");
	const destination = input.destinationTenantId;
	if (destination !== undefined) {
		if (operation !== "move" || !validOpaqueId(destination))
			invalid("only a move names a destination tenant");
		if (destination !== tenantId)
			throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "crossTenantMove");
	}
	const subjects = Object.freeze(required as ResourceRef[]);
	const participants = boundLifecycleParticipants({ actor, owner, required: subjects });
	const distinct = new Set(participants.map((entry) => JSON.stringify(entry.subject)));
	if (distinct.size > MAX_BOUND_PARTICIPANTS)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "too many participants");
	const identity = { ...journalFields(input), ...(resource === undefined ? {} : { resource }) };
	const plan: MembershipPlan = Object.freeze({
		operation,
		tenantId,
		participants,
		lifecycleOperation: operation,
		...identity,
	});
	return startInvocation(
		kit,
		Object.freeze({
			kind: "lifecycle" as const,
			operation,
			tenantId,
			actor,
			...identity,
			lifecycle: Object.freeze({
				owner,
				required: subjects,
				...(destination === undefined ? {} : { destinationTenantId: destination as string }),
			}),
			participants,
		}),
		plan,
		run,
	);
}

/** Refuse a route the bound profile does not support, before any alternate identity route. */
export function refuseBoundRoute(route: string): void {
	if (live()) throw new MembershipBridgeError("UNSUPPORTED_ROUTE", route);
}

/**
 * A fresh attempt keeps every pin and forgets the previous attempt's plan and attestations: a
 * proof of an earlier attempt is never current again.
 */
export function beginBoundAttempt(): void {
	const state = live();
	if (!state) return;
	if (state.failure) throw state.failure;
	state.plan = undefined;
	state.openingCommand = false;
	state.attempt += 1;
	clearAllProofs(state);
}

/** Before a replay read or a write: forget `adapter`'s attestations of this attempt. */
export function clearBoundProof(adapter: object): void {
	const state = live();
	if (!state) return;
	if (state.pending) {
		const error = new MembershipBridgeError("CONCURRENT_VERIFICATION");
		failScope(state.pending.record, state.pending.scopedTransaction, error);
		throw error;
	}
	clearAdapterProofs(state, adapter);
}

/** A reused transaction may already carry a newer proof from another invocation. */
function deleteProof(record: AdapterRecord, tx: object, proof: Proof): void {
	if (record.verifiedLifecycles.get(tx) === proof) record.verifiedLifecycles.delete(tx);
	if (record.verifiedWrites.get(tx) === proof) record.verifiedWrites.delete(tx);
	if (record.verifiedReplays.get(tx) === proof) record.verifiedReplays.delete(tx);
	if (record.verifiedCompletions.get(tx) === proof) record.verifiedCompletions.delete(tx);
	if (record.verifiedNoops.get(tx) === proof) record.verifiedNoops.delete(tx);
}

function clearAdapterProofs(state: InvocationState, adapter: object): void {
	const record = adapters.get(adapter);
	const attested = state.proofs.get(adapter);
	if (record && attested) {
		for (const { tx, proof } of attested.values()) deleteProof(record, tx, proof);
	}
	state.proofs.delete(adapter);
	state.outcomes.delete(adapter);
}

function clearAllProofs(state: InvocationState): void {
	for (const adapter of state.proofs.keys()) clearAdapterProofs(state, adapter);
}

const OUTCOME_KEYS = [
	"resultingSharingRevision",
	"incarnationId",
	"eventId",
	"sameOwnerNoop",
] as const;

const RECEIPT_KEYS = [...OUTCOME_KEYS, "invitationId"] as const;

function sameJournal(a: MembershipPlan, b: MembershipPlan): boolean {
	return (
		a.operation === b.operation &&
		a.tenantId === b.tenantId &&
		a.lifecycleOperation === b.lifecycleOperation &&
		(a.resource === undefined
			? b.resource === undefined
			: b.resource !== undefined && sameRef(a.resource, b.resource)) &&
		JOURNAL_KEYS.every((key) => a[key] === b[key])
	);
}

/** A write must cover the entire ordered vector, including inactive witnesses. */
function sameCore(a: MembershipPlan, b: MembershipPlan): boolean {
	return (
		sameJournal(a, b) &&
		a.participants.length === b.participants.length &&
		a.participants.every((entry, index) => sameParty(entry, b.participants[index]))
	);
}

function sameParty(
	entry: MembershipParticipant,
	other: MembershipParticipant | undefined,
): boolean {
	return (
		other !== undefined &&
		entry.role === other.role &&
		entry.positive === other.positive &&
		sameRef(entry.subject, other.subject)
	);
}

function samePlan(a: MembershipPlan, b: MembershipPlan): boolean {
	return (
		sameCore(a, b) &&
		a.invitationId === b.invitationId &&
		OUTCOME_KEYS.every((key) => a[key] === b[key])
	);
}

/** Only an attestation of this exact transaction, invocation and attempt may precede completion. */
function checkCompletion(
	record: AdapterRecord,
	state: InvocationState,
	tx: object,
	plan: MembershipPlan,
	explicit: boolean,
): void {
	const attested = state.proofs.get(record.adapter);
	if (attested?.has("replay") || state.outcomes.get(record.adapter)?.replay !== undefined)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "conflicting completion");
	const current = (phase: "write" | "lifecycle", proof: Proof | undefined) =>
		proof !== undefined &&
		attested?.get(phase)?.proof === proof &&
		proof.invocation === state.token &&
		proof.attempt === state.attempt &&
		samePlan(proof.plan, state.plan ?? actorPlan(state));
	const write = record.verifiedWrites.get(tx);
	const written = current("write", write);
	if (!written && !current("lifecycle", record.verifiedLifecycles.get(tx)))
		throw new MembershipBridgeError("EVIDENCE_MISSING", "completion proof");
	const confirmed =
		written && record.verifiedNoops.get(tx) === write && attested?.get("noop")?.proof === write;
	const priorNoop = state.outcomes.get(record.adapter)?.noopConfirmed === true;
	if (priorNoop && !confirmed)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "same-owner completion");
	if (explicit && confirmed && plan.sameOwnerNoop !== true)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "missing same-owner outcome");
	if (
		plan.sameOwnerNoop === true &&
		(!confirmed ||
			plan.expectedSharingRevision === undefined ||
			plan.resultingSharingRevision !== plan.expectedSharingRevision ||
			plan.eventId !== undefined)
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "same-owner completion");
}

/** An issue lookup has the lookup operation, but still needs the stored invitation identity. */
function requiresReceiptInvitation(state: InvocationState, plan: MembershipPlan): boolean {
	return (
		plan.operation === "issueInvitation" ||
		state.commandKind === "issueInvitation" ||
		state.requireReceiptInvitation
	);
}

/** An opening command vector can gain stored parties, but its own order and polarity are fixed. */
function replayCore(
	state: InvocationState,
	plan: MembershipPlan,
	receipt: MembershipPlan,
): boolean {
	if (!state.openingCommand || plan.participants.length === receipt.participants.length)
		return sameCore(plan, receipt);
	if (!sameJournal(plan, receipt)) return false;
	let index = 0;
	for (const party of receipt.participants) {
		if (sameParty(party, plan.participants[index])) index++;
	}
	return index === plan.participants.length;
}

/** A stored issue receipt must name the committed invitation, independently of any candidate. */
function coversReplay(
	state: InvocationState,
	plan: MembershipPlan,
	receipt: MembershipPlan,
): boolean {
	return (
		replayCore(state, plan, receipt) &&
		OUTCOME_KEYS.every((key) => plan[key] === undefined || plan[key] === receipt[key]) &&
		(requiresReceiptInvitation(state, plan)
			? receipt.invitationId !== undefined
			: plan.invitationId === undefined || plan.invitationId === receipt.invitationId)
	);
}

/** The writer distinguishes a fresh transfer to the current owner from a receipt read. */
function confirmSameOwnerNoop(adapter: object, scopedTransaction: object): void {
	const record = adapters.get(adapter);
	if (!record?.kit) throw new MembershipBridgeError("NOT_ATTACHED");
	const state = requireInvocation(record.kit);
	if (poisonedTransactions.has(scopedTransaction))
		throw poisonedTransactions.get(scopedTransaction);
	const proof = record.verifiedWrites.get(scopedTransaction);
	const attested = state.proofs.get(adapter);
	const outcomes = state.outcomes.get(adapter);
	const former = proof?.plan.participants.find((entry) => entry.role === "formerOwner");
	const destination = proof?.plan.participants.find((entry) => entry.role === "destination");
	if (
		!proof ||
		!attested ||
		state.pending ||
		!state.plan ||
		proof.invocation !== state.token ||
		proof.attempt !== state.attempt ||
		proof.plan.operation !== "transferOwnership" ||
		!samePlan(proof.plan, state.plan) ||
		!former?.positive ||
		!destination?.positive ||
		!sameRef(former.subject, destination.subject) ||
		attested.get("write")?.proof !== proof ||
		attested.has("replay") ||
		record.verifiedReplays.has(scopedTransaction) ||
		attested.has("completion") ||
		record.verifiedCompletions.has(scopedTransaction) ||
		outcomes?.completion !== undefined ||
		outcomes?.replay !== undefined
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "same-owner transfer");
	state.outcomes.set(adapter, { ...outcomes, noopConfirmed: true });
	record.verifiedNoops.set(scopedTransaction, proof);
	attested.set("noop", { tx: scopedTransaction, proof });
}

/** Require fresh evidence from the exact adapter call and attempt that returned the result. */
export function requireBoundProof(
	adapter: object,
	phases: readonly ("replay" | "write" | "noop")[],
	returnedRevision?: string,
): void {
	const state = live();
	if (!state) return;
	if (state.failure) throw state.failure;
	const record = adapters.get(adapter);
	const attested = state.proofs.get(adapter);
	const plan = state.plan;
	// Internal proof-only checks omit the third argument. A returned result must supply
	// the attested value even when an untyped adapter omitted its revision.
	const outcomes = state.outcomes.get(adapter);
	const matchesRevision = (outcome: MembershipPlan | undefined) =>
		arguments.length < 3 ||
		outcome?.resultingSharingRevision === undefined ||
		outcome.resultingSharingRevision === returnedRevision;
	const proven = phases.some((phase) => {
		const attestation = attested?.get(phase);
		if (!attestation || !record || record.kit !== state.kit || !plan) return false;
		const { tx, proof } = attestation;
		if (
			poisonedTransactions.has(tx) ||
			proof.invocation !== state.token ||
			proof.attempt !== state.attempt ||
			!positiveIn(proof.plan, state.actor)
		)
			return false;
		if (phase === "replay")
			return (
				!outcomes?.noopConfirmed &&
				record.verifiedReplays.get(tx) === proof &&
				matchesRevision(proof.plan) &&
				matchesRevision(outcomes?.replay) &&
				coversReplay(state, plan, proof.plan)
			);
		if (attested?.has("replay") || outcomes?.replay !== undefined) return false;
		if (
			phase === "write" &&
			(attested?.has("noop") ||
				record.verifiedNoops.has(tx) ||
				outcomes?.noopConfirmed === true ||
				outcomes?.completion?.sameOwnerNoop === true)
		)
			return false;
		if (
			phase === "noop" &&
			arguments.length >= 3 &&
			plan.expectedSharingRevision !== undefined &&
			returnedRevision !== plan.expectedSharingRevision
		)
			return false;
		if (
			record.verifiedWrites.get(tx) !== proof ||
			!samePlan(proof.plan, plan) ||
			!matchesRevision(outcomes?.completion)
		)
			return false;
		const completion = attested?.get("completion");
		if (
			completion?.tx === tx &&
			(record.verifiedCompletions.get(tx) !== completion.proof ||
				!matchesRevision(completion.proof.plan))
		)
			return false;
		return (
			phase === "write" ||
			(record.verifiedNoops.get(tx) === proof && attested?.get("write")?.proof === proof)
		);
	});
	if (!proven) throw new MembershipBridgeError("EVIDENCE_MISSING", "mutation proof");
}

function sameRef(a: ResourceRef, b: ResourceRef): boolean {
	return a.type === b.type && a.id === b.id;
}

function actorPlan(state: InvocationState): MembershipPlan {
	return Object.freeze({
		operation: state.operation,
		tenantId: state.tenantId,
		participants: Object.freeze([
			Object.freeze({ role: "actor" as const, subject: state.actor, positive: true }),
		]),
	});
}

/** Validate and freeze a plan for this invocation: exact refs, its tenant, at most 64 subjects. */
function capturePlan(
	state: InvocationState,
	plan: Omit<MembershipPlan, "tenantId">,
): MembershipPlan {
	const data = exactRecord(
		plan,
		["participants", "operation"],
		[
			"invitationId",
			"tenantId",
			"resource",
			...JOURNAL_KEYS,
			"lifecycleOperation",
			...OUTCOME_KEYS,
		],
	);
	if (!data || ("tenantId" in data && data.tenantId !== state.tenantId))
		throw new MembershipBridgeError("EVIDENCE_MISSING", "malformed plan");
	const listed = denseArray(data.participants);
	if (typeof data.operation !== "string" || data.operation.length === 0 || !listed)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "malformed plan");
	const participants: MembershipParticipant[] = [];
	const distinct = new Set<string>();
	for (const value of listed) {
		const participant = exactRecord(
			value,
			["role", "subject", "positive"],
			["tenantId"],
		) as unknown as MembershipParticipant | undefined;
		const subject = refOf(participant?.subject);
		if (
			!participant ||
			!ROLES.has(participant.role) ||
			!subject ||
			(participant.tenantId !== undefined && participant.tenantId !== state.tenantId)
		)
			throw new MembershipBridgeError("EVIDENCE_MISSING", "malformed participant");
		distinct.add(JSON.stringify([subject.type, subject.id]));
		participants.push(
			Object.freeze({
				role: participant.role,
				subject,
				positive: participant.positive === true,
				...(participant.tenantId === undefined ? {} : { tenantId: participant.tenantId }),
			}),
		);
	}
	if (distinct.size > MAX_BOUND_PARTICIPANTS)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "too many participants");
	const resource = refOf(data.resource);
	const {
		lifecycleOperation,
		resultingSharingRevision,
		incarnationId,
		eventId,
		sameOwnerNoop,
		invitationId,
	} = data;
	if (
		!validJournal(data) ||
		("resource" in data && !resource) ||
		("lifecycleOperation" in data &&
			lifecycleOperation !== "initialize" &&
			lifecycleOperation !== "delete" &&
			lifecycleOperation !== "move") ||
		("resultingSharingRevision" in data && !canonical(resultingSharingRevision, COUNTER)) ||
		("incarnationId" in data && !validOpaqueId(incarnationId)) ||
		("eventId" in data && !validOpaqueId(eventId)) ||
		("invitationId" in data && !validOpaqueId(invitationId)) ||
		("sameOwnerNoop" in data && typeof sameOwnerNoop !== "boolean") ||
		(sameOwnerNoop === true && eventId !== undefined)
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "malformed journal");
	return Object.freeze({
		...data,
		...(resource === undefined ? {} : { resource }),
		operation: data.operation,
		tenantId: state.tenantId,
		participants: Object.freeze(participants),
	}) as MembershipPlan;
}

/** Terminal for this invocation: a pin is never refreshed or rebound. */
function mismatch(state: InvocationState): never {
	state.failure ??= new MembershipBridgeError("PIN_MISMATCH");
	throw state.failure;
}

function pinRole(state: InvocationState, key: string, value: string): void {
	const pinned = JSON.stringify([state.tenantId, key]);
	const existing = state.rolePins.get(pinned);
	if (existing === undefined) state.rolePins.set(pinned, value);
	else if (existing !== value) mismatch(state);
}

/**
 * Insert-once role pins: each single-occupancy role names one subject and one polarity for the
 * whole invocation. A later plan may add roles but never rebind one. An issue candidate and
 * the invitation named by a stored receipt are separate, independently immutable identities.
 */
function pinPlan(state: InvocationState, plan: MembershipPlan, phase?: MembershipPhase): void {
	if (plan.resource)
		pinRole(state, "resource", JSON.stringify([plan.resource.type, plan.resource.id]));
	for (const key of ["idempotencyKey", "idempotencyFingerprint", "lifecycleOperation"] as const) {
		if (plan[key] !== undefined) pinRole(state, key, plan[key]);
	}
	// A receipt describes one committed outcome, even across repeated probes.
	if (phase === "replay") {
		for (const key of OUTCOME_KEYS) {
			if (plan[key] !== undefined) pinRole(state, key, String(plan[key]));
		}
	}
	// Lifecycle requests may name several required subjects. Each position is a separate pin.
	let subjectIndex = 0;
	for (const entry of plan.participants) {
		const role = entry.role === "subject" ? `subject:${subjectIndex++}` : entry.role;
		pinRole(state, role, JSON.stringify([entry.subject.type, entry.subject.id, entry.positive]));
	}
	if (plan.invitationId !== undefined) {
		const key = !requiresReceiptInvitation(state, plan)
			? "invitationId"
			: phase === "replay"
				? "replayInvitationId"
				: "candidateInvitationId";
		pinRole(state, key, plan.invitationId);
	}
}

/**
 * An explicit plan handed to `verify`: exactly this invocation's tenant and current operation,
 * consistent with every pin. It is used for this verification only and never replaces the
 * sealed plan.
 */
function sealOrCheckPlan(
	state: InvocationState,
	plan: MembershipPlan,
	phase: MembershipPhase,
	previous?: MembershipPlan,
): MembershipPlan {
	const supplied = capturePlan(state, plan);
	if (
		previous &&
		RECEIPT_KEYS.some((key) => previous[key] !== undefined && previous[key] !== supplied[key])
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "changed outcome");
	if (!Object.hasOwn(plan, "tenantId") || plan.tenantId !== state.tenantId)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "plan tenant");
	const base = state.plan;
	if (supplied.operation !== (base?.operation ?? state.operation))
		throw new MembershipBridgeError("EVIDENCE_MISSING", "plan operation");
	if (
		phase !== "completion" &&
		phase !== "replay" &&
		OUTCOME_KEYS.some((key) => supplied[key] !== undefined)
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "premature outcome");
	pinPlan(state, supplied, phase);
	if (!base && phase !== "completion") return supplied;
	const core = base ?? actorPlan(state);
	// Inherit omitted request fields, never an issue candidate's ID as a stored receipt.
	const sealed = Object.freeze({
		...journalFields(core),
		...(core.resource === undefined ? {} : { resource: core.resource }),
		...(core.lifecycleOperation === undefined
			? {}
			: { lifecycleOperation: core.lifecycleOperation }),
		...(core.invitationId === undefined ||
		(phase === "replay" && requiresReceiptInvitation(state, core))
			? {}
			: { invitationId: core.invitationId }),
		...supplied,
	});
	const matches =
		phase === "replay"
			? replayCore(state, core, sealed)
			: sameCore(core, sealed) &&
				(phase === "completion" || core.invitationId === sealed.invitationId);
	if (!matches) throw new MembershipBridgeError("EVIDENCE_MISSING", "sealed plan");
	return sealed;
}

/**
 * Seal this attempt's participant plan. Organization calls do nothing. A bound plan always
 * includes the actor as a positive participant and must agree with every role pin.
 */
export function sealBoundPlan(
	plan: Omit<MembershipPlan, "tenantId">,
	options?: { readonly requireReceiptInvitation?: boolean; readonly openingCommand?: boolean },
): void {
	const state = live();
	if (!state) return;
	if (state.failure) throw state.failure;
	if (options?.requireReceiptInvitation === true) state.requireReceiptInvitation = true;
	const sealed = capturePlan(state, plan);
	if (!sealed.participants.some((entry) => entry.positive && sameRef(entry.subject, state.actor)))
		throw new MembershipBridgeError("EVIDENCE_MISSING", "the actor must be a positive participant");
	pinPlan(state, sealed);
	state.plan = sealed;
	state.openingCommand = options?.openingCommand === true;
}

function positiveIn(plan: MembershipPlan, subject: ResourceRef): boolean {
	return plan.participants.some((entry) => entry.positive && sameRef(entry.subject, subject));
}

/**
 * For the generic fence after the backend's ordered pass: organization is always true. A bound
 * attempt must name the exact adapter and scoped transaction whose write verification completed
 * in this invocation and attempt, and every subject must be a positive participant of both the
 * verified plan and the sealed one. A poisoned transaction rethrows its first failure.
 */
export function boundSubsetVerified(
	subjects: readonly ResourceRef[],
	target?: { readonly adapter: object; readonly scopedTransaction: object },
): boolean {
	const state = live();
	if (!state) return true;
	const adapter = plainObject(target) ? target.adapter : undefined;
	const scopedTransaction = plainObject(target) ? target.scopedTransaction : undefined;
	if (!plainObject(adapter) || !plainObject(scopedTransaction)) return false;
	const record = adapters.get(adapter);
	if (!record || record.kit !== state.kit) return false;
	if (poisonedTransactions.has(scopedTransaction))
		throw poisonedTransactions.get(scopedTransaction);
	const proof = record.verifiedWrites.get(scopedTransaction);
	const attestation = state.proofs.get(adapter)?.get("write");
	const plan = state.plan;
	return (
		proof !== undefined &&
		attestation !== undefined &&
		attestation.tx === scopedTransaction &&
		attestation.proof === proof &&
		state.pending === undefined &&
		proof.invocation === state.token &&
		proof.attempt === state.attempt &&
		state.failure === undefined &&
		plan !== undefined &&
		samePlan(proof.plan, plan) &&
		subjects.every((subject) => positiveIn(proof.plan, subject) && positiveIn(plan, subject))
	);
}

function hookProperty(receiver: unknown, key: string): unknown {
	if (!plainObject(receiver)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(receiver, key);
	return descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined;
}

/** Approve an immutable snapshot, keeping each original method's receiver. */
export function authorizeBoundHooks(kitToken: MembershipKitToken, hooks: object): void {
	const kit = kits.get(kitToken);
	const deadline = hookProperty(hooks, "deadline");
	const enter = hookProperty(hooks, "enter");
	const beforeCommit = hookProperty(hooks, "beforeCommit");
	const remainingMs = hookProperty(deadline, "remainingMs");
	const existing = approvedHooks.get(hooks);
	if (
		!kit ||
		typeof enter !== "function" ||
		types.isProxy(enter) ||
		typeof beforeCommit !== "function" ||
		types.isProxy(beforeCommit) ||
		typeof remainingMs !== "function" ||
		types.isProxy(remainingMs) ||
		(existing && existing.kit !== kit)
	)
		invalid("only the kit's own mutation hooks are approved");
	if (existing) return;
	const captured = Object.freeze<MutationTransactionHooks>({
		deadline: Object.freeze({ remainingMs: () => Reflect.apply(remainingMs, deadline, []) }),
		enter: (tx) => Reflect.apply(enter, hooks, [tx]),
		beforeCommit: (tx, revision) => Reflect.apply(beforeCommit, hooks, [tx, revision]),
	});
	approvedHooks.set(hooks, Object.freeze({ kit, captured }));
}

export function assertBoundHooks(
	access: { readonly callbacks: object },
	hooks: unknown,
): MutationTransactionHooks {
	const entry = plainObject(hooks) ? approvedHooks.get(hooks) : undefined;
	if (!entry || runtimes.get(access.callbacks) !== entry.kit)
		throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "mutationHooks");
	return entry.captured;
}

function pin(state: InvocationState, key: string, value: string): void {
	const existing = state.pins.get(key);
	if (existing === undefined) state.pins.set(key, value);
	else if (existing !== value) mismatch(state);
}

function canonical(value: unknown, pattern: RegExp): value is string {
	return typeof value === "string" && pattern.test(value) && BigInt(value) <= MAX_INT8;
}

/**
 * Kit only: record one verified scope for the live invocation of `kitToken`. Deployment, epoch,
 * counter and the subject's generation are pinned insert-once; a different value is terminal. The
 * release check is mandatory.
 */
export function verifiedScope(
	kitToken: MembershipKitToken,
	input: MembershipScopeInput,
): MembershipScope {
	const kit = plainObject(kitToken) ? kits.get(kitToken) : undefined;
	if (!kit) invalid("unknown kit");
	const state = requireInvocation(kit);
	const record = exactRecord(
		input,
		["tenantId", "subject", "deploymentId", "restoreEpoch", "tenantCounter", "generation"],
		["releaseCheck"],
	);
	const subject = exactRecord(record?.subject, ["type", "id"]);
	if (
		!record ||
		!subject ||
		record.tenantId !== state.tenantId ||
		!validOpaqueId(subject.type) ||
		!validOpaqueId(subject.id) ||
		!validOpaqueId(record.deploymentId) ||
		!validOpaqueId(record.restoreEpoch) ||
		!canonical(record.tenantCounter, COUNTER) ||
		!canonical(record.generation, GENERATION)
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "malformed scope evidence");
	if (typeof record.releaseCheck !== "function")
		throw new MembershipBridgeError("EVIDENCE_MISSING", "releaseCheck");
	const deploymentId = record.deploymentId as string;
	const restoreEpoch = record.restoreEpoch as string;
	const ref = Object.freeze({ type: subject.type as string, id: subject.id as string });
	pin(state, "deployment", JSON.stringify([deploymentId, restoreEpoch]));
	pin(state, "counter", record.tenantCounter);
	const key = JSON.stringify([deploymentId, restoreEpoch, state.tenantId, ref.type, ref.id]);
	pin(state, key, record.generation);
	const scope = token<MembershipScope>();
	scopes.set(scope, {
		invocation: state.token,
		tenantId: state.tenantId,
		subject: ref,
		deploymentId,
		restoreEpoch,
		tenantCounter: record.tenantCounter,
		generation: record.generation,
		releaseCheck: record.releaseCheck as ScopeState["releaseCheck"],
	});
	state.scopes.set(JSON.stringify([ref.type, ref.id]), scope);
	return scope;
}

/** Kit only: the generation pinned for one subject in `invocation`, as canonical decimal text. */
export function pinnedGeneration(
	kitToken: MembershipKitToken,
	invocation: MembershipInvocation,
	key: {
		readonly deploymentId: string;
		readonly restoreEpoch: string;
		readonly subject: ResourceRef;
	},
): string | undefined {
	const kit = plainObject(kitToken) ? kits.get(kitToken) : undefined;
	const state = plainObject(invocation) ? invocations.get(invocation) : undefined;
	if (!kit || state?.kit !== kit) invalid("unknown kit or invocation");
	return state.pins.get(
		JSON.stringify([
			key.deploymentId,
			key.restoreEpoch,
			state.tenantId,
			key.subject.type,
			key.subject.id,
		]),
	);
}

/** The latest verified scope of `subject` in the live invocation (point reads, audit). */
export function invocationScope(subject: ResourceRef): MembershipScope | undefined {
	return live()?.scopes.get(JSON.stringify([subject.type, subject.id]));
}

function liveScope(scope: unknown): ScopeState | undefined {
	const state = plainObject(scope) ? scopes.get(scope) : undefined;
	const owner = state && invocations.get(state.invocation);
	return owner?.active && !owner.failure && context.getStore() === state?.invocation
		? state
		: undefined;
}

/** Bind a verified scope of the live invocation to one page object, once. */
export function bindPageScope(page: object, scope: MembershipScope): void {
	if (!plainObject(page) || pages.has(page) || !liveScope(scope))
		throw new MembershipBridgeError("EVIDENCE_MISSING", "page scope");
	pages.set(page, scope);
}

/** The scope bound to `page`, while its invocation is live. */
export function readPageScope(page: object): MembershipScope | undefined {
	const scope = pages.get(page);
	return scope !== undefined && liveScope(scope) ? scope : undefined;
}

export function clearPageScope(page: object): void {
	pages.delete(page);
}

/**
 * Kit only: bind the verified scope and the resource incarnation an audit page was read under to
 * the page object the adapter returns, once.
 */
export function bindAuditScope(page: object, scope: MembershipScope, incarnationId: string): void {
	if (
		!plainObject(page) ||
		auditPages.has(page) ||
		!liveScope(scope) ||
		!validOpaqueId(incarnationId)
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "audit scope");
	auditPages.set(page, Object.freeze({ scope, incarnationId }));
}

/** The audit evidence bound to `page`, while its invocation is live. */
export function readAuditScope(
	page: object,
): { readonly scope: MembershipScope; readonly incarnationId: string } | undefined {
	const evidence = plainObject(page) ? auditPages.get(page) : undefined;
	return evidence !== undefined && liveScope(evidence.scope) ? evidence : undefined;
}

export function clearAuditScope(page: object): void {
	if (plainObject(page)) auditPages.delete(page);
}

/** Whether `scope` is live evidence for exactly this tenant and subject. */
export function scopeFor(scope: unknown, tenantId: string, subject: ResourceRef): boolean {
	const state = liveScope(scope);
	return state !== undefined && state.tenantId === tenantId && sameRef(state.subject, subject);
}

/** Whether two scopes carry identical deployment, epoch, counter, tenant, subject and generation. */
export function sameScope(a: MembershipScope, b: MembershipScope): boolean {
	const left = liveScope(a);
	const right = liveScope(b);
	return (
		left !== undefined &&
		right !== undefined &&
		left.deploymentId === right.deploymentId &&
		left.restoreEpoch === right.restoreEpoch &&
		left.tenantCounter === right.tenantCounter &&
		left.tenantId === right.tenantId &&
		left.generation === right.generation &&
		sameRef(left.subject, right.subject)
	);
}

/**
 * The veto-only release check after the page transaction completed. It receives nothing. A
 * missing or dead scope fails closed; any answer but `true`, or a failure, discards the whole page
 * and is terminal for the invocation: it is never retried.
 */
export async function releaseVeto(scope: MembershipScope | undefined): Promise<void> {
	const state = scope === undefined ? undefined : liveScope(scope);
	if (!state || typeof state.releaseCheck !== "function") {
		const error = new MembershipBridgeError("EVIDENCE_MISSING", "releaseCheck");
		const owner = live();
		if (owner) owner.failure ??= error;
		throw error;
	}
	let answer: unknown;
	try {
		answer = await state.releaseCheck.call(undefined);
	} catch {
		answer = false;
	}
	if (answer !== true || !liveScope(scope)) {
		const owner = invocations.get(state.invocation) as InvocationState;
		owner.failure ??= new MembershipBridgeError("EVIDENCE_MISSING", "release vetoed");
		throw new AccessListingUnavailableError("changed");
	}
}

/**
 * The bound tail of one cursor kind, built from live verified scopes only: subject-access appends
 * the target generation (also when actor = target), audit the live resource incarnation.
 */
export function cursorBinding(
	kind: MembershipCursorKind,
	actor: MembershipScope,
	extra: { readonly target?: MembershipScope; readonly incarnationId?: string } = {},
): MembershipCursorBinding {
	const state = liveScope(actor);
	const target = extra.target === undefined ? undefined : liveScope(extra.target);
	if (
		!state ||
		(kind === "subject-access") !== (target !== undefined) ||
		(kind === "audit") !== validOpaqueId(extra.incarnationId) ||
		(target !== undefined &&
			(target.deploymentId !== state.deploymentId ||
				target.restoreEpoch !== state.restoreEpoch ||
				target.tenantCounter !== state.tenantCounter ||
				target.tenantId !== state.tenantId))
	)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "cursor binding");
	const tail = [
		MEMBERSHIP_CURSOR_DOMAIN,
		state.deploymentId,
		state.restoreEpoch,
		state.tenantCounter,
		state.generation,
		...(target === undefined ? [] : [target.generation]),
		...(kind === "audit" ? [extra.incarnationId as string] : []),
	];
	const binding = token<MembershipCursorBinding>();
	bindings.set(binding, {
		kind,
		tenantId: state.tenantId,
		actor: state.subject,
		target: target?.subject,
		tail: Object.freeze(tail),
	});
	return binding;
}

/**
 * The tail a cursor of `kind` for this tenant, actor and optional target is bound to, or
 * `undefined` when `binding` is not exactly such evidence.
 */
export function cursorBindingTail(
	binding: unknown,
	kind: MembershipCursorKind,
	scope: { readonly tenantId: string; readonly actor: ResourceRef; readonly target?: ResourceRef },
): readonly string[] | undefined {
	const state = plainObject(binding) ? bindings.get(binding) : undefined;
	if (
		!state ||
		state.kind !== kind ||
		state.tenantId !== scope.tenantId ||
		!sameRef(state.actor, scope.actor) ||
		(state.target === undefined
			? scope.target !== undefined
			: scope.target === undefined || !sameRef(state.target, scope.target))
	)
		return undefined;
	return state.tail;
}

/**
 * The frozen version-1 entry point. Only these members cross a package boundary; everything else
 * stays private to Sharing.
 */
export const membershipBridgeV1 = Object.freeze(
	Object.assign(Object.create(null) as object, {
		protocol: MEMBERSHIP_BRIDGE_PROTOCOL,
		capabilities: MEMBERSHIP_BRIDGE_CAPABILITIES,
		createKitToken,
		registerAdapter,
		attachAdapter,
		attachSharingRuntime,
		authorizeBoundHooks,
		confirmSameOwnerNoop,
		verifiedScope,
		pinnedGeneration,
		bindPageScope,
		readPageScope,
		clearPageScope,
		bindAuditScope,
		readAuditScope,
		clearAuditScope,
	}),
) as Readonly<{
	protocol: typeof MEMBERSHIP_BRIDGE_PROTOCOL;
	capabilities: typeof MEMBERSHIP_BRIDGE_CAPABILITIES;
	createKitToken: typeof createKitToken;
	registerAdapter: typeof registerAdapter;
	attachAdapter: typeof attachAdapter;
	attachSharingRuntime: typeof attachSharingRuntime;
	authorizeBoundHooks: typeof authorizeBoundHooks;
	confirmSameOwnerNoop: typeof confirmSameOwnerNoop;
	verifiedScope: typeof verifiedScope;
	pinnedGeneration: typeof pinnedGeneration;
	bindPageScope: typeof bindPageScope;
	readPageScope: typeof readPageScope;
	clearPageScope: typeof clearPageScope;
	bindAuditScope: typeof bindAuditScope;
	readAuditScope: typeof readAuditScope;
	clearAuditScope: typeof clearAuditScope;
}>;
