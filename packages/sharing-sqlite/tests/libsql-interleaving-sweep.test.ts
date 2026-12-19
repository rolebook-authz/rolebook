import { Database } from "bun:sqlite";
import { afterAll, describe, expect, onTestFinished, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { type Client, createClient, type Transaction } from "@libsql/client";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createHmacInvitationTokens, createSharing, defineSharing } from "@rolebook/sharing";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import {
	MEMBER,
	openSharingWorld,
	preparedWorld,
	type WorldControl,
} from "./fixtures/sharing-world.mjs";
import { temporaryDirectory } from "./support.js";

/*
 * The interleaving sweep (design item 9) on libSQL (@libsql/client, local file), on a DELIBERATELY
 * RETAINED client: the application keeps the client the executor's function returns and, at one
 * point of a Sharing command, runs one interference with it. That breaks rule 1 on purpose. Two
 * things the application can hold:
 *
 * - "client": the client itself. Its statements run on the client's idle connection, where the
 *   executor's bare query() runs; the executor's transactions run on a connection the SDK detaches
 *   from the client (`client.transaction()`), which the client cannot reach.
 * - "transaction object": also the SDK's Transaction object for the executor's transaction while
 *   one is open (as code wrapping `client.transaction()` could keep it), and the client otherwise.
 *
 * Points, interferences and assertions are those of executor-interleaving-sweep.test.ts. The
 * interference is asynchronous here, as libSQL's API is: at a statement point the executor waits
 * for it; at a microtask point it runs alongside the command.
 *
 * NOT DETECTABLE, counted and asserted as the known limits, never as passes:
 * - "write" on the transaction object joins the executor's transaction and is lost when that
 *   transaction is rolled back, as on bun:sqlite.
 * - "commit" on the transaction object between two checks saves what the executor wrote before it:
 *   the command fails with SqliteTransactionEndedError over a partial state, as on bun:sqlite.
 * - "replace" through the transaction object (6e): one `executeMultiple("ROLLBACK; BEGIN")` rolls
 *   back what the executor wrote and begins a new transaction on the same connection, and `closed`
 *   stays false, so every later check passes: the rest commits as if it were Rolebook's, and the
 *   command can report APPLIED over a partial state. (Two `execute()` calls cannot do it: after the
 *   ROLLBACK the SDK refuses every further statement on the object, TRANSACTION_CLOSED.) On the
 *   client it runs on the idle connection only, where the executor runs bare queries; any state it
 *   leaves is counted.
 */

type Command = "grantRole" | "revokeMember";
type Interference = "write" | "own transaction" | "commit" | "rollback" | "replace";
type Mode = "statement" | "microtask";
type Target = "client" | "transaction object";

const COMMANDS: readonly Command[] = ["grantRole", "revokeMember"];
const INTERFERENCES: readonly Interference[] = [
	"write",
	"own transaction",
	"commit",
	"rollback",
	"replace",
];
const MODES: readonly Mode[] = ["statement", "microtask"];
const TARGETS: readonly Target[] = ["client", "transaction object"];
const MAX_POINTS = 1_000;
/*
 * The errors each interference may produce on each target, by class name and code: each one is
 * terminal. On the client, only an "own transaction" is seen: its BEGIN on the client's idle
 * connection is left open when the application's ROLLBACK finds nothing of its own, and the
 * executor's next bare query() refuses it (5d). On the transaction object, a "commit" or "rollback"
 * ends the executor's transaction, reported at its next check (5b, 5c, 6a); an "own transaction"
 * does that too, or, while no executor transaction is open, reaches the client and is refused as
 * foreign. A "replace" (6e) and a "write" are never seen. Any other error, a SQLite or SDK error
 * or another of the executor's named errors included, is a violation.
 */
const ENDED = "SqliteTransactionEndedError/SQLITE_TRANSACTION_ENDED";
const FOREIGN = "SqliteForeignTransactionError/SQLITE_FOREIGN_TRANSACTION";
const ALLOWED_ERRORS: Record<Target, Record<Interference, ReadonlySet<string>>> = {
	client: {
		write: new Set(),
		"own transaction": new Set([FOREIGN]),
		commit: new Set(),
		rollback: new Set(),
		replace: new Set(),
	},
	"transaction object": {
		write: new Set(),
		"own transaction": new Set([ENDED, FOREIGN]),
		commit: new Set([ENDED]),
		rollback: new Set([ENDED]),
		replace: new Set(),
	},
};

const modules = {
	createSqliteSharingAdapter,
	createSqliteMembershipEligibilityFence,
	applyResourceSharingMigrations,
	createSharing,
	defineSharing,
	createHmacInvitationTokens,
	definePolicy,
	trustedResource,
};

type Hook = (sql: string) => unknown;

function sqlOf(statement: unknown): string {
	return typeof statement === "string" ? statement : String((statement as { sql: string }).sql);
}

/**
 * FAULT INJECTION: a client the test keeps, instrumented so `control.after(sql)` runs (and is
 * awaited) after each statement the executor runs completes, and so the open transaction object is
 * known.
 */
function retainedClient(file: string) {
	const client = createClient({ url: `file:${file}` });
	const held: { transaction?: Transaction | undefined } = {};
	const after = async (control: WorldControl, sql: string) => {
		await (control.after as Hook | undefined)?.(sql);
	};
	const wrap = (control: WorldControl): Client =>
		new Proxy(client, {
			get(target, key) {
				if (key === "execute")
					return async (statement: unknown) => {
						const sql = sqlOf(statement);
						control.statements.push(sql);
						const result = await target.execute(statement as never);
						await after(control, sql);
						return result;
					};
				if (key === "transaction")
					return async (mode: "write" | "deferred") => {
						control.statements.push(`BEGIN ${mode}`);
						const transaction = await target.transaction(mode);
						held.transaction = transaction;
						await after(control, `BEGIN ${mode}`);
						return new Proxy(transaction, {
							get(inner, property) {
								if (property === "execute")
									return async (statement: unknown) => {
										const sql = sqlOf(statement);
										control.statements.push(sql);
										const result = await inner.execute(statement as never);
										await after(control, sql);
										return result;
									};
								if (property === "commit" || property === "rollback")
									return async () => {
										control.statements.push(String(property).toUpperCase());
										await inner[property]();
										await after(control, String(property).toUpperCase());
									};
								const item = Reflect.get(inner, property);
								return typeof item === "function" ? item.bind(inner) : item;
							},
						});
					};
				const item = Reflect.get(target, key);
				return typeof item === "function" ? item.bind(target) : item;
			},
		});
	return { client, held, wrap };
}

type Retained = ReturnType<typeof retainedClient>;
type World = Awaited<ReturnType<typeof openSharingWorld>>;

async function world(retained: Retained, idPrefix: string, prepared = false) {
	const options = {
		modules,
		idPrefix,
		executorFor: (control: WorldControl) => createLibsqlExecutor(() => retained.wrap(control)),
	};
	return prepared ? preparedWorld(options) : openSharingWorld(options);
}

let runs = 0;

function execute(world: World, command: Command) {
	const target = { resource: { type: "project", id: "p1" }, subject: MEMBER };
	return world.tenant().execute(
		command === "grantRole"
			? {
					kind: "grantRole",
					...target,
					role: "viewer",
					idempotencyKey: "sweep",
				}
			: { kind: "revokeMember", ...target, idempotencyKey: "sweep" },
	);
}

/** Every sharing table and the resource row, read from the file by an observer connection. */
function fingerprint(file: string): string {
	const database = new Database(file, { readonly: true });
	try {
		const all = (sql: string) => database.prepare(sql).all() as Record<string, unknown>[];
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
	} finally {
		database.close();
	}
}

function notes(file: string): Set<string> {
	const database = new Database(file, { readonly: true });
	try {
		return new Set(
			(
				database.prepare("SELECT id FROM app_note").all() as Array<{
					id: string;
				}>
			).map((row) => row.id),
		);
	} finally {
		database.close();
	}
}

/** A file with the project initialized (and the member granted, for a revoke), checkpointed. */
async function prepareTemplate(command: Command) {
	// Each scenario creates hundreds of databases. Release them before the next scenario starts.
	const directory = temporaryDirectory();
	onTestFinished(directory.dispose);
	const file = join(directory.path, `template-${++runs}.db`);
	const base = retainedClient(file);
	const prepared = await world(base, "id", true);
	await prepared.executor.query("CREATE TABLE app_note (id TEXT PRIMARY KEY)");
	if (command === "revokeMember") {
		const granted = await prepared.grant(MEMBER, "setup");
		if (granted.code !== "APPLIED") throw new Error(`setup grant: ${granted.code}`);
	}
	await prepared.executor.query("PRAGMA wal_checkpoint(TRUNCATE)");
	await prepared.executor.close();
	const before = fingerprint(file);
	const clean = join(directory.path, `clean-${++runs}.db`);
	copyFileSync(file, clean);
	const cleanWorld = await world(retainedClient(clean), `id_r${runs}`);
	const applied = await execute(cleanWorld, command);
	if (applied.code !== "APPLIED") throw new Error(`clean run: ${applied.code}`);
	await cleanWorld.executor.close();
	return { directory: directory.path, file, before, after: fingerprint(clean) };
}

interface Point {
	readonly fired: boolean;
	readonly violations: readonly string[];
	readonly limit?: "replace" | "joined write lost" | "partial after commit" | undefined;
	readonly outcome: string;
}

/**
 * Runs the interference through `on`, one statement after another, as the application would. On
 * the transaction object a "replace" is one executeMultiple(), the only way it can run there.
 */
async function interfere(
	on: {
		execute(sql: string): Promise<unknown>;
		executeMultiple?(sql: string): Promise<unknown>;
	},
	onTransactionObject: boolean,
	interference: Interference,
	acknowledged: string[],
): Promise<string> {
	const note = `note-${acknowledged.length + 1}`;
	try {
		switch (interference) {
			case "write":
				await on.execute(`INSERT INTO app_note VALUES ('${note}')`);
				acknowledged.push(note);
				return "written";
			case "own transaction":
				try {
					await on.execute("BEGIN IMMEDIATE");
					await on.execute(`INSERT INTO app_note VALUES ('${note}')`);
					await on.execute("COMMIT");
					acknowledged.push(note);
					return "committed";
				} catch (error) {
					try {
						await on.execute("ROLLBACK");
					} catch {
						// Nothing was open.
					}
					return `rolled back after: ${(error as Error).message}`;
				}
			case "commit":
				await on.execute("COMMIT");
				return "committed";
			case "rollback":
				await on.execute("ROLLBACK");
				return "rolled back";
			case "replace":
				if (onTransactionObject && on.executeMultiple) {
					await on.executeMultiple("ROLLBACK; BEGIN");
					return "rolled back and began in one call";
				}
				await on.execute("ROLLBACK");
				await on.execute("BEGIN");
				return "rolled back and began";
		}
	} catch (error) {
		return `failed: ${(error as Error).message}`;
	}
}

async function runPoint(
	target: Target,
	command: Command,
	interference: Interference,
	mode: Mode,
	point: number,
	expected: Awaited<ReturnType<typeof prepareTemplate>>,
): Promise<Point> {
	const file = join(expected.directory, `point-${++runs}.db`);
	copyFileSync(expected.file, file);
	const retained = retainedClient(file);
	const sweepWorld = await world(retained, `id_r${runs}`);
	const acknowledged: string[] = [];
	let answer = "";
	let fired = false;
	let inRolebookTransaction = false;
	const fire = async () => {
		fired = true;
		const open = retained.held.transaction;
		inRolebookTransaction = open !== undefined && !open.closed;
		const onTransactionObject =
			target === "transaction object" && open !== undefined && !open.closed;
		const on = onTransactionObject && open ? open : retained.client;
		answer = await interfere(on, onTransactionObject, interference, acknowledged);
	};
	let statements = 0;
	if (mode === "statement")
		sweepWorld.control.after = ((sql: string) => {
			void sql;
			statements += 1;
			return statements === point ? fire() : undefined;
		}) as WorldControl["after"];
	let done = false;
	const running = execute(sweepWorld, command).then(
		(value: { code: string }) => ({ code: value.code }),
		(error: unknown) => ({ error: error as Error }),
	);
	void running.finally(() => {
		done = true;
	});
	let firing: Promise<void> | undefined;
	if (mode === "microtask")
		for (let tick = 1; !done && tick <= 100_000; tick += 1) {
			await Promise.resolve();
			if (!done && tick === point) firing = fire();
		}
	const settled = await running;
	await firing;
	sweepWorld.control.after = undefined;
	const leftOpen = retained.held.transaction;
	try {
		if (!fired) return { fired, violations: [], outcome: "" };
		const violations: string[] = [];
		const reported = "code" in settled ? settled.code : settled.error.name;
		const kind =
			"error" in settled
				? `${settled.error.name}/${String((settled.error as { code?: unknown }).code)}`
				: undefined;
		const terminal = kind !== undefined && ALLOWED_ERRORS[target][interference].has(kind);
		if (kind !== undefined && !terminal)
			violations.push(`unexpected error ${kind}: ${(settled as { error: Error }).error.message}`);
		if (terminal) {
			const after = await sweepWorld.executor.query("SELECT 1").then(
				() => "usable",
				(error: Error) => error.name,
			);
			if (after !== "SqliteExecutorRetiredError")
				violations.push(`${reported} but the executor is ${after}`);
		}
		// The executor's own transaction is never left open, whatever the command answered.
		if (leftOpen && !leftOpen.closed) violations.push("the executor left its transaction open");
		// The application's own transaction on the client's connection, if the interference left one
		// open, is its business: commit it, as an application finishing its work would.
		await retained.client.execute("COMMIT").catch(() => undefined);
		const state = fingerprint(file);
		const label =
			state === expected.before ? "before" : state === expected.after ? "after" : "PARTIAL";
		const saved = notes(file);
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
		// A retry on a new executor and client (the old executor may be retired) converges.
		await sweepWorld.executor.close().catch(() => undefined);
		retained.client.close();
		const retryWorld = await world(retainedClient(file), `id_s${runs}`);
		const retry = await execute(retryWorld, command);
		await retryWorld.executor.close();
		const final = fingerprint(file);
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
		// The SDK never closes a transaction's detached connection; the test closes what it kept.
		leftOpen?.close();
		retained.client.close();
	}
}

const summary: Record<string, unknown> = {};
afterAll(() => {
	if (process.env.ROLEBOOK_PRINT_EVIDENCE) console.log(JSON.stringify(summary, null, 2));
});

for (const target of TARGETS)
	describe(`interleaving sweep on libSQL (retained ${target})`, () => {
		for (const command of COMMANDS)
			for (const interference of INTERFERENCES)
				test(`${command} against ${interference}, at every statement and microtask point`, async () => {
					const expected = await prepareTemplate(command);
					const violations: string[] = [];
					const limits: Record<string, number> = {};
					const points: Record<Mode, number> = { statement: 0, microtask: 0 };
					for (const mode of MODES)
						for (let point = 1; point <= MAX_POINTS; point += 1) {
							const result = await runPoint(target, command, interference, mode, point, expected);
							if (!result.fired) break;
							points[mode] = point;
							for (const violation of result.violations)
								violations.push(`${mode} ${point}: ${violation} (${result.outcome})`);
							if (result.limit) limits[result.limit] = (limits[result.limit] ?? 0) + 1;
						}
					summary[`libsql ${target} ${command} ${interference}`] = {
						points,
						limits,
					};
					expect(violations).toEqual([]);
					expect(points.statement).toBeGreaterThan(5);
					expect(points.microtask).toBeGreaterThan(5);
					// The known limits occur where they are stated, and only there.
					if (target === "transaction object") {
						if (interference === "replace") expect(limits.replace ?? 0).toBeGreaterThan(0);
						if (interference === "write")
							expect(limits["joined write lost"] ?? 0).toBeGreaterThan(0);
						if (interference === "commit")
							expect(limits["partial after commit"] ?? 0).toBeGreaterThan(0);
					} else {
						// The client never reaches the executor's transaction.
						expect(limits["joined write lost"]).toBeUndefined();
						expect(limits["partial after commit"]).toBeUndefined();
					}
					if (interference !== "replace") expect(limits.replace).toBeUndefined();
					if (interference !== "write") expect(limits["joined write lost"]).toBeUndefined();
					if (interference !== "commit") expect(limits["partial after commit"]).toBeUndefined();
				}, 600_000);
	});
