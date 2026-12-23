import type { Pool, PoolClient } from "pg";
import { admit, type Admission } from "./admission.js";
import { resolveAuthority } from "./authority.js";
import { fetchCatalog, preamble, preparesCatalog } from "./catalog.js";
import { captureContext, captureOptions, captureRegistration } from "./descriptor.js";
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
	prepared = false,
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
		const rows = await fetchCatalog(client, options, previous, tenant, prepared);
		healthy();
		return admit(options, rows, previous, options.mode === "database");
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
async function register<T extends Required<QueryOptions | DatabaseOptions>>(options: T) {
	const { pool, source } = options;
	const { admission: previous, major: registeredMajor } = await transaction(
		pool,
		async (client, healthy) => {
			const result = await open(client, options, healthy);
			await validateOperands(client, source, result.admission, result.major);
			return result;
		},
	);
	const prepared = preparesCatalog(pool, registeredMajor);
	async function operation<T>(input: ListContext, work: (snapshot: Snapshot) => Promise<T>) {
		const context = captureContext(input, source.tenant.codec as KeyCodec);
		return transaction(pool, async (client, healthy) => {
			const { admission, major, clockHex } = await open(
				client,
				options,
				healthy,
				previous,
				context.tenant,
				prepared,
			);
			const instantMicros = unixMicros(clockHex);
			const authority = await resolveAuthority(
				client,
				options,
				admission,
				major,
				context,
				instantMicros,
				healthy,
			);
			healthy();
			const snapshot = {
				client,
				context,
				instantMicros,
				admission,
				major,
				source,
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
