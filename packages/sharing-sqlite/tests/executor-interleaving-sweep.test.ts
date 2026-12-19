import { Database } from "bun:sqlite";
import { afterAll, describe, expect, onTestFinished, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createHmacInvitationTokens, createSharing, defineSharing } from "@rolebook/sharing";
import * as bun from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
} from "../src/index.js";
import {
	betterSqliteHandle,
	driverConnection,
	nodeSqliteHandle,
} from "./fixtures/executor-ownership.mjs";
import { MEMBER, openSharingWorld, preparedWorld } from "./fixtures/sharing-world.mjs";
import { temporaryDirectory } from "./support.js";

/*
 * The interleaving sweep (design item 9), on a DELIBERATELY RETAINED handle: the application keeps
 * the connection the factory returns and, at one point of a Sharing command, runs one interference
 * on it. That breaks rule 1 on purpose; it is the misuse the executor's checks exist to catch, and
 * this sweep shows what they catch and what they cannot. The command is repeated once per point,
 * over every point the application can run at:
 *
 * - "statement": just after the n-th statement the executor runs completes, the last moment
 *   application code can act before the executor's next check or statement;
 * - "microtask": the n-th microtask turn after the command starts, transactions open or not.
 *
 * Interferences: a plain write ("write"); a transaction of the application's own ("own
 * transaction": BEGIN IMMEDIATE, a write, COMMIT, rolled back if any step fails); a bare COMMIT; a
 * bare ROLLBACK; ROLLBACK then BEGIN ("replace"); and a bare BEGIN left open ("begin").
 *
 * Asserted at every point, for each command, interference and driver:
 * - a command that reports APPLIED left the sharing tables exactly as after it;
 * - an error is exactly one this interference is allowed to produce (ALLOWED_ERRORS, by class name
 *   and code), and after it the executor is retired;
 * - a retry with the same idempotency key, on a new executor, ends with the after-state and its
 *   receipt agrees (ALREADY_APPLIED when the change was saved, APPLIED when it was not);
 * - the connection is left outside any transaction.
 *
 * NOT DETECTABLE (6e), counted and asserted as the known limits, never as passes:
 * - "replace" between two of Rolebook's checks: the new transaction is taken as Rolebook's own.
 *   What Rolebook wrote before is gone, and the rest commits (or is rolled back) with the
 *   application's transaction: the command can report APPLIED over a partial state.
 * - "write" inside a Rolebook transaction joins it: if Rolebook then rolls that transaction back
 *   (every write's routing transaction does, on purpose), the application's acknowledged write is
 *   rolled back with it.
 * - "commit" between two checks is detected at the next check, but what Rolebook wrote before it
 *   is saved: the command fails with SqliteTransactionEndedError over a partial state.
 */

type Command = "grantRole" | "revokeMember";
type Interference = "write" | "own transaction" | "commit" | "rollback" | "replace" | "begin";
type Mode = "statement" | "microtask";
type DriverName = "bun:sqlite" | "better-sqlite3" | "node:sqlite";

const COMMANDS: readonly Command[] = ["grantRole", "revokeMember"];
const INTERFERENCES: readonly Interference[] = [
	"write",
	"own transaction",
	"commit",
	"rollback",
	"replace",
	"begin",
];
const MODES: readonly Mode[] = ["statement", "microtask"];
const DRIVERS: readonly DriverName[] = ["bun:sqlite", "better-sqlite3", "node:sqlite"];
const MAX_POINTS = 1_000;
/*
 * The errors each interference may produce, by class name and code, on every driver, command,
 * mode and point: each one is terminal. The interferences reach Rolebook only through the
 * transaction-ended checks (5b, 5c, 6a): a "commit", a "rollback" or the ROLLBACK of an "own
 * transaction" that failed to begin ends Rolebook's transaction, and Rolebook reports it at its
 * next check. A "begin" left open between two of Rolebook's calls is found when the next one starts
 * (5d); one just after Rolebook's own ROLLBACK leaves the connection in a transaction, and the check
 * after the ROLLBACK reports its cleanup as failed (6d). A "write" or "replace" is never seen (6e). Any other error, a SQLite error or another of the
 * executor's named errors included, is a violation.
 */
const ENDED = "SqliteTransactionEndedError/SQLITE_TRANSACTION_ENDED";
const FOREIGN = "SqliteForeignTransactionError/SQLITE_FOREIGN_TRANSACTION";
const CLEANUP_FAILED = "SqliteCleanupFailedError/SQLITE_CLEANUP_FAILED";
const ALLOWED_ERRORS: Record<Interference, ReadonlySet<string>> = {
	write: new Set(),
	"own transaction": new Set([ENDED]),
	commit: new Set([ENDED]),
	rollback: new Set([ENDED]),
	replace: new Set(),
	begin: new Set([FOREIGN, CLEANUP_FAILED]),
};

const BetterSqlite = createRequire(import.meta.url)("better-sqlite3") as new (path: string) => {
	readonly open: boolean;
	exec(sql: string): void;
	close(): void;
};

function connect(driver: DriverName, file: string) {
	if (driver === "bun:sqlite") {
		const database = new Database(file);
		let open = true;
		const handle = {
			prepare: (sql: string) => database.prepare(sql),
			get inTransaction() {
				return database.inTransaction;
			},
			close: () => {
				open = false;
				database.close();
			},
		};
		database.exec("PRAGMA synchronous = FULL");
		return driverConnection(database, handle, () => open);
	}
	if (driver === "better-sqlite3") {
		const database = new BetterSqlite(file);
		database.exec("PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL");
		return driverConnection(database, betterSqliteHandle(database), () => database.open);
	}
	const database = new DatabaseSync(file);
	database.exec("PRAGMA synchronous = FULL");
	return driverConnection(database, nodeSqliteHandle(database), () => database.isOpen);
}

const modules = {
	createBunSqliteExecutor: bun.createBunSqliteExecutor,
	createSqliteSharingAdapter,
	createSqliteMembershipEligibilityFence,
	applyResourceSharingMigrations,
	createSharing,
	defineSharing,
	createHmacInvitationTokens,
	definePolicy,
	trustedResource,
};

type Connection = ReturnType<typeof connect>;
type World = Awaited<ReturnType<typeof openSharingWorld>>;

let runs = 0;

function execute(world: World, command: Command) {
	const target = { resource: { type: "project", id: "p1" }, subject: MEMBER };
	return world
		.tenant()
		.execute(
			command === "grantRole"
				? { kind: "grantRole", ...target, role: "viewer", idempotencyKey: "sweep" }
				: { kind: "revokeMember", ...target, idempotencyKey: "sweep" },
		);
}

/** Every sharing table and the resource row, row by row; times and generated ids masked. */
function fingerprint(connection: Connection): string {
	const all = (sql: string) => {
		const statement = connection.database.prepare(sql) as unknown as {
			all(): Record<string, unknown>[];
		};
		return statement.all();
	};
	return all(
		"SELECT name FROM sqlite_schema WHERE type = 'table' AND (name = 'project' OR name LIKE 'project\\_rolebook\\_%' ESCAPE '\\') ORDER BY name",
	)
		.map(({ name }) => {
			const rows = all(`SELECT * FROM "${String(name)}"`)
				.map((row) =>
					JSON.stringify(
						Object.fromEntries(
							Object.entries(row).map(([column, value]) => [
								column,
								column.endsWith("_at") && value !== null
									? "<time>"
									: typeof value === "bigint"
										? Number(value)
										: typeof value === "string"
											? value.replace(/^id(?:_[rs]\d+)?_\d+$/, "<generated id>")
											: value,
							]),
						),
					),
				)
				.sort();
			return `${String(name)}: ${rows.join(" ")}`;
		})
		.join("\n");
}

/** A file with the project initialized (and the member granted, for a revoke), checkpointed. */
async function prepareTemplate(driver: DriverName, command: Command) {
	// Each scenario creates hundreds of databases. Release them before the next scenario starts.
	const directory = temporaryDirectory();
	onTestFinished(directory.dispose);
	const file = join(directory.path, `template-${++runs}.db`);
	const base = connect(driver, file);
	const world = await preparedWorld({ modules, connection: base });
	await world.executor.query("CREATE TABLE app_note (id TEXT PRIMARY KEY)");
	if (command === "revokeMember") {
		const granted = await world.grant(MEMBER, "setup");
		if (granted.code !== "APPLIED") throw new Error(`setup grant: ${granted.code}`);
	}
	await world.executor.query("PRAGMA wal_checkpoint(TRUNCATE)");
	const before = fingerprint(base);
	await world.executor.close();
	// The after-state: the same command, clean, on a copy.
	const clean = join(directory.path, `clean-${++runs}.db`);
	copyFileSync(file, clean);
	const connection = connect(driver, clean);
	const cleanWorld = await openSharingWorld({ modules, connection, idPrefix: `id_r${runs}` });
	const applied = await execute(cleanWorld, command);
	if (applied.code !== "APPLIED") throw new Error(`clean run: ${applied.code}`);
	const after = fingerprint(connection);
	await cleanWorld.executor.close();
	return { directory: directory.path, file, before, after };
}

interface Point {
	readonly fired: boolean;
	readonly violations: readonly string[];
	readonly limit?: "replace" | "joined write lost" | "partial after commit" | undefined;
	readonly outcome: string;
}

function interfere(connection: Connection, interference: Interference, acknowledged: string[]) {
	const note = `note-${acknowledged.length + 1}`;
	try {
		switch (interference) {
			case "write":
				connection.exec(`INSERT INTO app_note VALUES ('${note}')`);
				acknowledged.push(note);
				return "written";
			case "own transaction":
				try {
					connection.exec("BEGIN IMMEDIATE");
					connection.exec(`INSERT INTO app_note VALUES ('${note}')`);
					connection.exec("COMMIT");
					acknowledged.push(note);
					return "committed";
				} catch (error) {
					// An application that could not begin its own transaction (Rolebook's is open)
					// rolls back what it thinks is its own.
					try {
						connection.exec("ROLLBACK");
					} catch {
						// Nothing was open.
					}
					return `rolled back after: ${(error as Error).message}`;
				}
			case "commit":
				connection.exec("COMMIT");
				return "committed";
			case "rollback":
				connection.exec("ROLLBACK");
				return "rolled back";
			case "replace":
				connection.exec("ROLLBACK");
				connection.exec("BEGIN");
				return "rolled back and began";
			case "begin":
				// A transaction of the application's left open: it fails inside Rolebook's.
				connection.exec("BEGIN");
				return "began";
		}
	} catch (error) {
		return `failed: ${(error as Error).message}`;
	}
}

async function runPoint(
	driver: DriverName,
	command: Command,
	interference: Interference,
	mode: Mode,
	point: number,
	expected: Awaited<ReturnType<typeof prepareTemplate>>,
): Promise<Point> {
	const file = join(expected.directory, `point-${++runs}.db`);
	copyFileSync(expected.file, file);
	const connection = connect(driver, file);
	const world = await openSharingWorld({ modules, connection, idPrefix: `id_r${runs}` });
	const acknowledged: string[] = [];
	let answer = "";
	let fired = false;
	let inRolebookTransaction = false;
	const fire = () => {
		fired = true;
		inRolebookTransaction = connection.inTransaction();
		answer = interfere(connection, interference, acknowledged);
	};
	let statements = 0;
	// Just after the n-th statement the executor runs completes: application code holding the
	// connection runs only between the executor's synchronous steps, so this is the last moment it
	// can act before whatever the executor checks or runs next. (Inside a statement's preparation,
	// between a check and its statement, only a wrapper of the connection itself could act; that is
	// the connection's own code, not an application interleaving, and no check can see it.)
	if (mode === "statement")
		world.control.after = () => {
			statements += 1;
			if (statements === point) fire();
		};
	let done = false;
	const running = execute(world, command).then(
		(value: { code: string }) => ({ code: value.code }),
		(error: unknown) => ({ error: error as Error }),
	);
	void running.finally(() => {
		done = true;
	});
	if (mode === "microtask")
		for (let tick = 1; !done && tick <= 100_000; tick += 1) {
			await Promise.resolve();
			if (!done && tick === point) fire();
		}
	const settled = await running;
	world.control.after = undefined;
	try {
		if (!fired) return { fired, violations: [], outcome: "" };
		const violations: string[] = [];
		// The application's own transaction, if the interference left one open, is its business:
		// commit it, as an application finishing its work would.
		if (connection.inTransaction()) connection.exec("COMMIT");
		const state = fingerprint(connection);
		const label =
			state === expected.before ? "before" : state === expected.after ? "after" : "PARTIAL";
		const reported = "code" in settled ? settled.code : settled.error.name;
		const kind =
			"error" in settled
				? `${settled.error.name}/${String((settled.error as { code?: unknown }).code)}`
				: undefined;
		const terminal = kind !== undefined && ALLOWED_ERRORS[interference].has(kind);
		if (kind !== undefined && !terminal)
			violations.push(`unexpected error ${kind}: ${(settled as { error: Error }).error.message}`);
		if (terminal) {
			const after = await world.executor.query("SELECT 1").then(
				() => "usable",
				(error: Error) => error.name,
			);
			if (after !== "SqliteExecutorRetiredError")
				violations.push(`${reported} but the executor is ${after}`);
		}
		const saved = new Set(
			(connection.database.prepare("SELECT id FROM app_note").all() as Array<{ id: string }>).map(
				(row) => row.id,
			),
		);
		const lost = acknowledged.filter((id) => !saved.has(id));
		let limit: Point["limit"];
		if (interference === "replace" && label === "PARTIAL") limit = "replace";
		else if (
			interference === "replace" &&
			"code" in settled &&
			settled.code === "APPLIED" &&
			label !== "after"
		)
			limit = "replace";
		else if (lost.length > 0 && interference === "write" && inRolebookTransaction)
			limit = "joined write lost";
		else if (
			label === "PARTIAL" &&
			interference === "commit" &&
			reported === "SqliteTransactionEndedError"
		)
			limit = "partial after commit";
		if (!limit) {
			if ("code" in settled && settled.code === "APPLIED" && label !== "after")
				violations.push(`APPLIED over the ${label} state`);
			if (label === "PARTIAL") violations.push(`partial state after ${reported}`);
			if (lost.length > 0) violations.push(`lost acknowledged writes ${lost.join(",")}`);
		}
		if (connection.inTransaction()) violations.push("the connection was left in a transaction");
		// A retry on a new executor and connection (the old executor may be retired) converges.
		await world.executor.close();
		const retryConnection = connect(driver, file);
		const retryWorld = await openSharingWorld({
			modules,
			connection: retryConnection,
			idPrefix: `id_s${runs}`,
		});
		const retry = await execute(retryWorld, command);
		const final = fingerprint(retryConnection);
		await retryWorld.executor.close();
		const retryExpected = label === "after" ? "ALREADY_APPLIED" : "APPLIED";
		if (!limit && retry.code !== retryExpected)
			violations.push(`retry answered ${retry.code}, expected ${retryExpected}`);
		if (!limit && final !== expected.after)
			violations.push("the retry did not reach the after-state");
		return {
			fired,
			violations,
			limit,
			outcome: `application ${answer} | command ${reported} | state ${label} | retry ${retry.code} | final ${final === expected.after ? "after" : "NOT after"}`,
		};
	} finally {
		if (connection.isOpen()) connection.database.close();
	}
}

const summary: Record<string, unknown> = {};
afterAll(() => {
	if (process.env.ROLEBOOK_PRINT_EVIDENCE) console.log(JSON.stringify(summary, null, 2));
});

for (const driver of DRIVERS)
	describe(`interleaving sweep on ${driver} (retained handle)`, () => {
		for (const command of COMMANDS)
			for (const interference of INTERFERENCES)
				test(`${command} against ${interference}, at every statement and microtask point`, async () => {
					const expected = await prepareTemplate(driver, command);
					const violations: string[] = [];
					const limits: Record<string, number> = {};
					const points: Record<Mode, number> = { statement: 0, microtask: 0 };
					for (const mode of MODES)
						for (let point = 1; point <= MAX_POINTS; point += 1) {
							const result = await runPoint(driver, command, interference, mode, point, expected);
							if (!result.fired) break;
							points[mode] = point;
							for (const violation of result.violations)
								violations.push(`${mode} ${point}: ${violation} (${result.outcome})`);
							if (result.limit) limits[result.limit] = (limits[result.limit] ?? 0) + 1;
						}
					summary[`${driver} ${command} ${interference}`] = { points, limits };
					expect(violations).toEqual([]);
					// The sweep reached past the command's last statement and microtask.
					expect(points.statement).toBeGreaterThan(5);
					expect(points.microtask).toBeGreaterThan(5);
					// The known limits occur exactly where they are stated, and only there.
					if (interference === "replace") expect(limits.replace ?? 0).toBeGreaterThan(0);
					if (interference === "write") expect(limits["joined write lost"] ?? 0).toBeGreaterThan(0);
					if (interference !== "replace") expect(limits.replace).toBeUndefined();
					if (interference !== "write") expect(limits["joined write lost"]).toBeUndefined();
					if (interference === "commit")
						expect(limits["partial after commit"] ?? 0).toBeGreaterThan(0);
					else expect(limits["partial after commit"]).toBeUndefined();
				}, 600_000);
	});
