/**
 * The trusted mutation-transaction port (internal; reached only through
 * `@rolebook/sharing/internal/transaction-runtime`). A first-party SQL adapter registers what it can
 * offer, and a tenant facade registers an `execute` that carries a caller's hooks into the one
 * storage transaction that writes the change:
 *
 * - `enter(tx)` runs at the start of that transaction, before any effect.
 * - `beforeCommit(tx, sharingRevision)` runs once the writer knows it made a fresh write and its
 *   revision, before the writer's final authority/expiry seal. A historical replay, a refusal and a
 *   rollback run no completion hook.
 *
 * Anything a hook throws leaves the transaction and rolls back every effect with it. The deadline is
 * one monotonic budget for the whole call: runtime resolution, connection acquisition, routing,
 * every retry and every backoff pause. An exhausted budget refuses before the next step with
 * `MutationDeadlineExceededError`; it never retries. Nothing here is a public API: a structurally
 * similar object is never a registered port.
 */
import type {
	SharingCommand,
	SharingMutationResult,
	SharingResourceConfigurations,
} from "./types.js";

/** One command's monotonic budget. */
export interface MutationDeadline {
	/** Whole milliseconds left; anything below 1 means the budget is spent. */
	remainingMs(): number;
}

/** The budget ran out before the next step. Nothing after that step ran. */
export class MutationDeadlineExceededError extends Error {
	readonly code = "MUTATION_DEADLINE_EXCEEDED" as const;
	constructor() {
		super("The mutation deadline was exceeded");
		this.name = "MutationDeadlineExceededError";
	}
}

/** The whole milliseconds left, or a throw once fewer than `minimum` remain. */
export function remainingMutationBudget(
	deadline: MutationDeadline | undefined,
	minimum = 1,
): number {
	if (deadline === undefined) return Number.POSITIVE_INFINITY;
	const remaining = Math.floor(deadline.remainingMs());
	if (!(remaining >= minimum)) throw new MutationDeadlineExceededError();
	return remaining;
}

/** A pause that never outlasts the budget: a pause that would is refused before it starts. */
export async function waitWithinMutationBudget(
	deadline: MutationDeadline | undefined,
	milliseconds: number,
	wait: (milliseconds: number) => Promise<void>,
): Promise<void> {
	if (deadline !== undefined && !(remainingMutationBudget(deadline) > milliseconds))
		throw new MutationDeadlineExceededError();
	if (milliseconds > 0) await wait(milliseconds);
	remainingMutationBudget(deadline);
}

export type MutationSqlValue = string | number | null;

/** The writer's own transaction, as a hook sees it. */
export interface MutationSqlTransaction {
	readonly dialect: "postgres" | "sqlite";
	/** The executor the adapter was built with: its identity names the database. */
	readonly executor: object;
	/**
	 * Whether this transaction runs under a server-enforced `transaction_timeout` set from the
	 * deadline (verified PostgreSQL 17 or 18 only).
	 */
	readonly bounded: boolean;
	/** One parameterized statement inside the transaction (`$n` on PostgreSQL, `?` on SQLite). */
	query(
		sql: string,
		values?: readonly MutationSqlValue[],
	): Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
	/** The writer's clock in epoch milliseconds: the adapter's configured clock, else the server's. */
	now(): Promise<number>;
}

export interface MutationTransactionHooks {
	readonly deadline: MutationDeadline;
	enter(tx: MutationSqlTransaction): Promise<void>;
	beforeCommit(tx: MutationSqlTransaction, sharingRevision: string): Promise<void>;
}

/** What a verified PostgreSQL 17/18 adapter offers a caller that must prove a command's absence. */
export interface MutationProof {
	/** The adapter's clock, read on its primary, in epoch milliseconds. */
	now(): Promise<number>;
	/**
	 * One short READ COMMITTED transaction on the adapter's primary, every statement and lock wait
	 * bounded by `timeoutMs`. It commits only when `operation` returns; a throw rolls it back.
	 */
	guard<T>(timeoutMs: number, operation: (tx: MutationSqlTransaction) => Promise<T>): Promise<T>;
}

/** A first-party adapter that honors `MutationTransactionHooks` on every write it makes. */
export interface MutationTransactionAdapter {
	readonly dialect: "postgres" | "sqlite";
	readonly executor: object;
	/** Present only for a verified PostgreSQL 17 or 18 primary on the adapter's checked executor. */
	proof(): Promise<MutationProof | undefined>;
}

/** The registered execute of one tenant facade. */
export interface MutationTransactionPort {
	/** The adapter port for a resource type, or undefined when its adapter would ignore hooks. */
	adapter(resourceType: string): MutationTransactionAdapter | undefined;
	execute(
		command: SharingCommand<SharingResourceConfigurations>,
		hooks: MutationTransactionHooks,
	): Promise<SharingMutationResult>;
}

const adapters = new WeakMap<object, MutationTransactionAdapter>();
const ports = new WeakMap<object, MutationTransactionPort>();
const requests = new WeakMap<object, MutationTransactionHooks>();

function validHooks(hooks: unknown): hooks is MutationTransactionHooks {
	if (hooks === null || typeof hooks !== "object") return false;
	const { deadline, enter, beforeCommit } = hooks as Record<string, unknown>;
	return (
		typeof enter === "function" &&
		typeof beforeCommit === "function" &&
		deadline !== null &&
		typeof deadline === "object" &&
		typeof (deadline as Record<string, unknown>).remainingMs === "function"
	);
}

/** First-party adapters only, at construction. */
export function registerMutationTransactionAdapter(
	adapter: object,
	port: MutationTransactionAdapter,
): void {
	if (adapters.has(adapter)) throw new TypeError("Mutation transaction adapter already registered");
	adapters.set(adapter, Object.freeze({ ...port }));
}

export function mutationTransactionAdapter(
	adapter: unknown,
): MutationTransactionAdapter | undefined {
	return adapter !== null && typeof adapter === "object" ? adapters.get(adapter) : undefined;
}

/** Sharing's own tenant facades only. */
export function registerMutationTransactionPort(
	tenant: object,
	port: MutationTransactionPort,
): void {
	ports.set(tenant, Object.freeze({ ...port }));
}

export function mutationTransactionPort(tenant: unknown): MutationTransactionPort | undefined {
	return tenant !== null && typeof tenant === "object" ? ports.get(tenant) : undefined;
}

/** Bind hooks to one adapter request (or enrolled entry input), checked once. */
export function bindMutationHooks<T extends object>(
	request: T,
	hooks: MutationTransactionHooks | undefined,
): T {
	if (hooks === undefined) return request;
	if (!validHooks(hooks)) throw new TypeError("Invalid mutation transaction hooks");
	requests.set(request, hooks);
	return request;
}

/** The hooks bound to an adapter request, if any. */
export function mutationHooksOf(request: unknown): MutationTransactionHooks | undefined {
	return request !== null && typeof request === "object" ? requests.get(request) : undefined;
}
