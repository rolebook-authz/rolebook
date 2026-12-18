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
 * SQLite applies `PRAGMA query_only = ...` when the statement is prepared; running a kept
 * statement again does not re-apply it. Returns the setting after each step.
 */
export function keptPragmaSteps(database) {
	const read = () => {
		const statement = database.prepare("PRAGMA query_only");
		const value = Number(Object.values(statement.get())[0]);
		statement.finalize?.();
		return value;
	};
	const steps = [];
	const on = database.prepare("PRAGMA query_only = ON");
	steps.push(read());
	database.prepare("PRAGMA query_only = OFF");
	steps.push(read());
	on.run();
	steps.push(read());
	return steps;
}
