import { types } from "node:util";
import type { BindInput, RolebookPolicy } from "@rolebook/core";
import type { Pool, PoolClient } from "pg";
import { admit, type Admission } from "./admission.js";
import { resolveAuthority } from "./authority.js";
import { checkInt4PolicyOperands } from "./axes.js";
import { fetchCatalog, preamble } from "./catalog.js";
import { captureContext, captureOptions, captureRegistration } from "./descriptor.js";
import {
	captureInt4Fact,
	snapshotPolicy,
	type CapturedInt4Fact,
	type Int4NumberFact,
} from "./int4-proof.js";
import { validateOperands, relationshipAuthority } from "./relationship-sql.js";
import {
	type KeyCodec,
	ListError,
	type ListContext,
	type QueryOptions,
	type DatabaseOptions,
} from "./types.js";

export function unixMicros(clockHex: string) {
	// decodeCatalog already checked the complete eight-byte hex field.
	return Buffer.from(clockHex, "hex").readBigInt64BE() + 946684800000000n;
}

function failed(): never {
	throw new ListError("TRANSACTION_FAILED");
}

const commands = ["BEGIN", "SET", "SET", "SET", "SET", "SET", "LOCK"];
async function open(
	client: PoolClient,
	options: Required<QueryOptions | DatabaseOptions>,
	healthy: () => void,
	previous?: Admission,
	tenant?: string,
	int4Fact?: CapturedInt4Fact,
) {
	try {
		const results = await client.query(preamble(options));
		healthy();
		if (
			!Array.isArray(results) ||
			results.length !== commands.length ||
			!commands.every((command, i) => results[i]?.command === command) ||
			client.getTransactionStatus() !== "T"
		)
			failed();
		const rows = await fetchCatalog(client, options, previous, tenant);
		healthy();
		return admit(options, rows, previous, options.mode === "database", int4Fact);
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			["42P01", "42703", "42809", "42501"].includes(String(error.code))
		)
			throw new ListError(previous ? "SOURCE_CHANGED" : "SOURCE_INVALID");
		throw error;
	}
}

// One owner from checkout through release. Read failures may leave the
// connection reusable after a confirmed rollback. A suspect commit never does.
async function transaction<T>(
	pool: Pool,
	body: (client: PoolClient, healthy: () => void) => Promise<T>,
): Promise<T> {
	let client: PoolClient;
	try {
		client = await pool.connect();
	} catch {
		failed();
	}
	let broken = false,
		discard = false;
	const markBroken = () => {
		broken = true;
	};
	const healthy = () => {
		if (broken) failed();
	};
	try {
		client.on("error", markBroken);
		if (client.getTransactionStatus() !== "I") {
			discard = true;
			failed();
		}
		const value = await body(client, healthy);
		healthy();
		discard = true;
		if (
			client.getTransactionStatus() !== "T" ||
			(await client.query("COMMIT")).command !== "COMMIT" ||
			client.getTransactionStatus() !== "I"
		)
			failed();
		healthy();
		discard = false;
		return value;
	} catch (error) {
		try {
			if (
				(await client.query("ROLLBACK")).command !== "ROLLBACK" ||
				client.getTransactionStatus() !== "I"
			)
				failed();
		} catch {
			discard = true;
			failed();
		}
		healthy();
		if (error instanceof ListError && error.code !== "TRANSACTION_FAILED") throw error;
		discard = true;
		throw new ListError("TRANSACTION_FAILED");
	} finally {
		try {
			client.release(discard || broken);
		} catch {
			failed();
		} finally {
			client.removeListener("error", markBroken);
		}
		healthy();
	}
}

export type Snapshot = Awaited<ReturnType<typeof resolveAuthority>> & {
	readonly client: PoolClient;
	readonly context: ListContext;
	readonly instantMicros: bigint;
	readonly admission: Admission;
	readonly major: number;
	readonly source: QueryOptions["source"];
	readonly equalityFacts: readonly string[];
	readonly int4Fact?: CapturedInt4Fact | undefined;
};

// Private entry for the executors. Only executor code gets the
// connection. Application code receives the much narrower QueryLease.
export async function registerSnapshot(input: QueryOptions) {
	const options = captureOptions(input);
	return Object.freeze(Object.assign(await register(options), { scanBudget: options.scanBudget }));
}
export async function registerDatabase(input: DatabaseOptions) {
	return Object.freeze(await register(captureOptions(input, true)));
}
export async function registerExecutor(input: unknown) {
	const options = captureRegistration(input);
	return Object.freeze(await register(options));
}
// Test-only entries for one finite int4 fact read as a number. The public
// registration never reaches them. The descriptor is captured before checkout.
export async function registerInt4Checked(input: QueryOptions, fact: Int4NumberFact) {
	const options = captureOptions(input);
	const run = await register(options, captureInt4Fact(fact, options.source));
	return Object.freeze(Object.assign(run, { scanBudget: options.scanBudget }));
}
export async function registerInt4Database(input: DatabaseOptions, fact: Int4NumberFact) {
	const options = captureOptions(input, true);
	const captured = captureInt4Fact(fact, options.source);
	if (options.strategy !== "domain") throw new ListError("PLAN_UNSUPPORTED");
	return Object.freeze(await register(options, captured));
}
async function register<T extends Required<QueryOptions | DatabaseOptions>>(
	options: T,
	int4Fact?: CapturedInt4Fact,
) {
	const { pool, source } = options;
	const { admission: previous, major: registeredMajor } = await transaction(
		pool,
		async (client, healthy) => {
			const result = await open(client, options, healthy, undefined, undefined, int4Fact);
			await validateOperands(client, source, result.admission, result.major);
			return result;
		},
	);
	async function operation<T>(input: ListContext, work: (snapshot: Snapshot) => Promise<T>) {
		const context = captureContext(input, source.tenant.codec as KeyCodec);
		return transaction(pool, async (client, healthy) => {
			const { admission, major, clockHex } = await open(
				client,
				options,
				healthy,
				previous,
				context.tenant,
				int4Fact,
			);
			const instantMicros = unixMicros(clockHex);
			let ownedPolicy: unknown;
			const resolveOptions = int4Fact
				? {
						...options,
						resolve: async (lease: Parameters<typeof options.resolve>[0]) => {
							const result = await options.resolve(lease);
							if (result === null || typeof result !== "object" || types.isProxy(result))
								throw new ListError("AUTHORITY_INVALID");
							const proto = Object.getPrototypeOf(result);
							if (proto !== Object.prototype && proto !== null)
								throw new ListError("AUTHORITY_INVALID");
							const keys = Reflect.ownKeys(result);
							if (keys.length !== 2 || !keys.includes("policy") || !keys.includes("binding"))
								throw new ListError("AUTHORITY_INVALID");
							const policyDesc = Object.getOwnPropertyDescriptor(result, "policy");
							const bindingDesc = Object.getOwnPropertyDescriptor(result, "binding");
							if (
								!policyDesc?.enumerable ||
								!Object.hasOwn(policyDesc, "value") ||
								policyDesc.value === undefined ||
								!bindingDesc?.enumerable ||
								!Object.hasOwn(bindingDesc, "value") ||
								bindingDesc.value === undefined ||
								types.isProxy(bindingDesc.value)
							)
								throw new ListError("AUTHORITY_INVALID");
							ownedPolicy = snapshotPolicy(policyDesc.value);
							const wrapped: { policy: RolebookPolicy; binding: BindInput } = Object.create(null);
							wrapped.policy = ownedPolicy as RolebookPolicy;
							wrapped.binding = bindingDesc.value as BindInput;
							return wrapped;
						},
					}
				: options;
			const authority = await resolveAuthority(
				client,
				resolveOptions,
				admission,
				major,
				context,
				instantMicros,
				healthy,
			);
			healthy();
			if (int4Fact) checkInt4PolicyOperands(ownedPolicy as RolebookPolicy, int4Fact);
			const snapshot = {
				client,
				context,
				instantMicros,
				admission,
				major,
				source,
				int4Fact,
				equalityFacts: options.mode === "database" ? options.equalityFacts : [],
				...authority,
			};
			await relationshipAuthority(snapshot);
			healthy();
			return work(snapshot);
		});
	}
	return Object.assign(operation, {
		options,
		source,
		major: registeredMajor,
	});
}
