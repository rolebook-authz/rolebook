import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The shared-connection guard against each application action, on one driver. Plain JavaScript,
// so the same table runs under bun:test (shared-connection-drivers.test.ts) and under Node
// (shared-connection-guard.node.mjs, for Node's own node:sqlite).

/**
 * The executor's structural connection over better-sqlite3. Its `inTransaction` already has the
 * executor's name; each call prepares a new statement, as the executor requires.
 */
export function betterSqliteHandle(database) {
	return {
		prepare(sql) {
			const statement = database.prepare(sql);
			return {
				columnNames: statement.reader ? statement.columns().map((column) => column.name) : [],
				all: (...values) => statement.all(...values),
				run: (...values) => statement.run(...values),
			};
		},
		get inTransaction() {
			return database.inTransaction;
		},
	};
}

/** The executor's structural connection over node:sqlite, which names the flag `isTransaction`. */
export function nodeSqliteHandle(database) {
	return {
		prepare(sql) {
			const statement = database.prepare(sql);
			return {
				columnNames: statement.columns().map((column) => column.name),
				all: (...values) => statement.all(...values),
				run: (...values) => statement.run(...values),
			};
		},
		get inTransaction() {
			return database.isTransaction;
		},
	};
}

/** SQLITE_READONLY as each driver reports it (node:sqlite: ERR_SQLITE_ERROR with errcode 8). */
export function isReadonly(error) {
	return (
		error?.code === "SQLITE_READONLY" ||
		error?.errcode === 8 ||
		error?.errno === 8 ||
		/attempt to write a readonly database/.test(String(error?.message))
	);
}

const ACTIONS = [
	["insert", "refused", (c) => c.exec("INSERT INTO app VALUES ('a')")],
	["insert through a statement prepared before the transaction", "refused", (c) => c.early.run()],
	[
		"update that matches no row",
		"refused",
		(c) => c.exec("UPDATE app SET id = 'z' WHERE id = 'none'"),
	],
	["CREATE TABLE", "refused", (c) => c.exec("CREATE TABLE app2 (id TEXT)")],
	[
		"the driver's transaction() helper",
		"refused",
		(c) => c.transaction(() => c.exec("INSERT INTO app VALUES ('t')")),
	],
	["read", "accepted", (c) => c.exec("SELECT count(*) FROM app")],
	["COMMIT", "ended", (c) => c.exec("COMMIT")],
	["ROLLBACK", "ended", (c) => c.exec("ROLLBACK")],
];

/**
 * `driver.open()` returns `{ handle, exec(sql), prepare(sql) -> { run() }, transaction?(fn),
 * inTransaction(), queryOnly(), count(sql), close() }`. Returns one result per action; the caller
 * asserts them.
 */
export async function runActionTable({
	driver,
	createBunSqliteExecutor,
	SqliteTransactionEndedError,
}) {
	const results = [];
	for (const [action, expected, act] of ACTIONS) {
		const connection = driver.open();
		try {
			if (action === "the driver's transaction() helper" && !connection.transaction) {
				results.push({
					driver: driver.name,
					action,
					skipped: "the driver has no transaction() helper",
				});
				continue;
			}
			connection.exec("CREATE TABLE app (id TEXT)");
			connection.exec("CREATE TABLE rb (id TEXT)");
			connection.early = connection.prepare("INSERT INTO app VALUES ('p')");
			const executor = createBunSqliteExecutor(connection.handle);
			const work = executor
				.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES ('1')");
					await new Promise((resolve) => setTimeout(resolve, 1));
					await tx.query("INSERT INTO rb VALUES ('2')");
				})
				.then(
					() => "committed",
					(error) => error,
				);
			while (!connection.inTransaction()) await Promise.resolve();
			let application = "accepted";
			try {
				act(connection);
			} catch (error) {
				application = isReadonly(error) ? "refused" : `failed: ${error?.message}`;
			}
			const rolebook = await work;
			const outcome =
				rolebook === "committed"
					? "committed"
					: rolebook instanceof SqliteTransactionEndedError
						? "SqliteTransactionEndedError"
						: `failed: ${rolebook?.message}`;
			const row = {
				driver: driver.name,
				action,
				application,
				rolebook: outcome,
				appRows: connection.count("SELECT count(*) AS n FROM app"),
				rolebookRows: connection.count("SELECT count(*) AS n FROM rb"),
				inTransaction: connection.inTransaction(),
				queryOnly: connection.queryOnly(),
			};
			connection.exec("INSERT INTO app VALUES ('later')");
			row.laterWrite = connection.count("SELECT count(*) AS n FROM app") === row.appRows + 1;
			row.expected = expectedRow(driver.name, action, expected);
			results.push(row);
		} finally {
			connection.close();
		}
	}
	return results;
}

function expectedRow(driverName, action, expected) {
	const common = {
		driver: driverName,
		action,
		appRows: 0,
		inTransaction: false,
		queryOnly: 0,
		laterWrite: true,
	};
	if (expected === "ended")
		return {
			...common,
			application: "accepted",
			rolebook: "SqliteTransactionEndedError",
			// A foreign COMMIT saves Rolebook's first insert; a foreign ROLLBACK discards it.
			rolebookRows: action === "COMMIT" ? 1 : 0,
		};
	return { ...common, application: expected, rolebook: "committed", rolebookRows: 2 };
}

/** Each driver's own connection, with what the table needs. */
export function driverConnection(name, database, handle, extra = {}) {
	const read = (sql) => {
		const statement = database.prepare(sql);
		const row = statement.get();
		statement.finalize?.();
		return Number(Object.values(row)[0]);
	};
	return {
		name,
		database,
		handle,
		exec: (sql) => database.exec(sql),
		prepare: (sql) => database.prepare(sql),
		inTransaction: () => handle.inTransaction,
		queryOnly: () => read("PRAGMA query_only"),
		count: read,
		close: () => database.close(),
		...extra,
	};
}

/**
 * SQLite applies `PRAGMA query_only = ...` when the statement is prepared, so running a kept
 * statement again does not reliably re-apply it. Returns the setting after each step of two
 * sequences: `preparedOnly`, where the setting was last changed by preparing another pragma
 * statement (the kept ON then does nothing: [1, 0, 0]), and `afterRun`, where it was changed by
 * running one (the kept ON is then recompiled and applies: [1, 0, 1]).
 */
export function keptPragmaSteps(database) {
	const read = () => {
		const statement = database.prepare("PRAGMA query_only");
		const value = Number(Object.values(statement.get())[0]);
		statement.finalize?.();
		return value;
	};
	const sequence = (runOff) => {
		const steps = [];
		const on = database.prepare("PRAGMA query_only = ON");
		steps.push(read());
		const off = database.prepare("PRAGMA query_only = OFF");
		if (runOff) off.run();
		steps.push(read());
		on.run();
		steps.push(read());
		on.finalize?.();
		off.finalize?.();
		database.exec("PRAGMA query_only = OFF");
		return steps;
	};
	return { preparedOnly: sequence(false), afterRun: sequence(true) };
}

const pause = (act) =>
	new Promise((resolve) =>
		setTimeout(() => {
			resolve(act());
		}, 1),
	);

/** Runs `act`, reporting how SQLite answered it. */
function attempt(act, connection) {
	try {
		act(connection);
		return "accepted";
	} catch (error) {
		return isReadonly(error) ? "refused" : `failed: ${error?.message}`;
	}
}

/**
 * One Rolebook transaction that inserts into `rb` twice. Application code on the same connection
 * runs from a timer while the operation awaits: `between` after the first insert, `end` after the
 * second, before COMMIT. With `fail`, the operation then throws. Returns what each side saw and
 * what is saved; `rolebook` is "committed" or the error the transaction rejected with.
 */
export async function transactionWithApplicationSteps({
	connection,
	createBunSqliteExecutor,
	options = {},
	between,
	end,
	fail = false,
}) {
	connection.exec("CREATE TABLE IF NOT EXISTS app (id TEXT)");
	connection.exec("CREATE TABLE IF NOT EXISTS rb (id TEXT)");
	const executor = createBunSqliteExecutor(connection.handle, options);
	const application = [];
	const step = (act) => (act ? pause(() => application.push(attempt(act, connection))) : undefined);
	const rolebook = await executor
		.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO rb VALUES ('1')");
			await step(between);
			await tx.query("INSERT INTO rb VALUES ('2')");
			await step(end);
			if (fail) throw new Error("operation failed");
			return "committed";
		})
		.catch((error) => error);
	return {
		application,
		rolebook,
		appRows: connection.count("SELECT count(*) FROM app"),
		rolebookRows: connection.count("SELECT count(*) FROM rb"),
		inTransaction: connection.inTransaction(),
		queryOnly: connection.queryOnly(),
	};
}

/**
 * The operation itself writes on the raw connection instead of through `tx` (as a lifecycle
 * callback that bypasses its transaction object would). Returns the error the transaction
 * rejected with and the driver's own error from the refused write.
 */
export async function rawWriteInsideOperation({ connection, createBunSqliteExecutor }) {
	connection.exec("CREATE TABLE IF NOT EXISTS app (id TEXT)");
	connection.exec("CREATE TABLE IF NOT EXISTS rb (id TEXT)");
	const executor = createBunSqliteExecutor(connection.handle);
	let driverError;
	const rolebook = await executor
		.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO rb VALUES ('1')");
			try {
				connection.exec("INSERT INTO app VALUES ('raw')");
			} catch (error) {
				driverError = error;
				throw error;
			}
		})
		.catch((error) => error);
	return {
		rolebook,
		driverError,
		appRows: connection.count("SELECT count(*) FROM app"),
		rolebookRows: connection.count("SELECT count(*) FROM rb"),
	};
}

/**
 * The operation writes to a second database whose file was moved away after it was opened
 * (SQLITE_READONLY_DBMOVED, or an I/O error on some builds) and rethrows that error. Returns the
 * error the transaction rejected with and the driver's own error.
 */
export async function movedDatabaseErrorInsideOperation({
	connection,
	openFile,
	createBunSqliteExecutor,
}) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-moved-"));
	try {
		const file = join(directory, "other.db");
		const other = openFile(file);
		other.exec("CREATE TABLE t (x)");
		renameSync(file, `${file}.moved`);
		connection.exec("CREATE TABLE IF NOT EXISTS rb (id TEXT)");
		const executor = createBunSqliteExecutor(connection.handle);
		let driverError;
		const rolebook = await executor
			.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO rb VALUES ('1')");
				try {
					other.exec("INSERT INTO t VALUES (1)");
				} catch (error) {
					driverError = error;
					throw error;
				}
			})
			.catch((error) => error);
		other.close();
		return { rolebook, driverError, rolebookRows: connection.count("SELECT count(*) FROM rb") };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * Rolebook statements that call an application SQL function `side_write()`, which inserts into
 * `app` on the same connection. `register(name, fn)` adds the function to the driver's connection.
 * Returns one row per statement: whether the statement succeeded, and what was saved.
 */
export async function sideWriteFunctionCases({ open, register, createBunSqliteExecutor }) {
	const statements = [
		"SELECT side_write() AS written",
		"INSERT INTO rb VALUES (side_write())",
		"WITH v AS (SELECT side_write() AS w) SELECT w FROM v",
	];
	const rows = [];
	for (const sql of statements)
		for (const fail of [false, true]) {
			const connection = open();
			try {
				connection.exec("CREATE TABLE app (id TEXT)");
				connection.exec("CREATE TABLE rb (id TEXT)");
				register(connection, "side_write", () => {
					connection.exec("INSERT INTO app VALUES ('side')");
					return 1;
				});
				const executor = createBunSqliteExecutor(connection.handle);
				const outcome = await executor
					.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query(sql);
						if (fail) throw new Error("operation failed");
					})
					.then(
						() => "committed",
						(error) =>
							error?.message === "operation failed"
								? "operation failed"
								: isReadonly(error)
									? "refused"
									: `failed: ${error?.message}`,
					);
				rows.push({
					sql,
					fail,
					outcome,
					appRows: connection.count("SELECT count(*) FROM app"),
					rolebookRows: connection.count("SELECT count(*) FROM rb"),
					inTransaction: connection.inTransaction(),
					queryOnly: connection.queryOnly(),
				});
			} finally {
				connection.close();
			}
		}
	return rows;
}
