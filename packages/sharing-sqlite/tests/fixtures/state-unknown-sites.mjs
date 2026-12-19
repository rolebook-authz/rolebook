/*
 * Every situation in which an executor throws SqliteTransactionStateUnknownError (6h), made with a
 * real database: the read of the transaction state throws at that point. Each site returns the
 * error, the read's error, what was sent to the database at and after that point, and whether the
 * executor is retired afterwards. Shared by the sharing-sqlite tests (the retry classifier and the
 * routing walk) and the connector's (its fence walk), which pass in the package's API.
 *
 * FAULT INJECTION ONLY: the factory returns a handle (or a libSQL client) the fixture keeps, so
 * that its state read can throw on cue. Applications must never do this.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const readFailure = () => new Error("injected: the transaction state cannot be read");

async function rejection(promise) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

/** A bun:sqlite connection behind a handle whose `inTransaction` throws on cue. */
function bunHandle() {
	const database = new Database(":memory:");
	database.exec("CREATE TABLE t (x INTEGER)");
	const control = { unreadable: false, readError: readFailure(), sent: [] };
	const handle = {
		prepare(sql) {
			control.sent.push(sql);
			return database.prepare(sql);
		},
		get inTransaction() {
			if (control.unreadable) throw control.readError;
			return database.inTransaction;
		},
		close: () => database.close(),
	};
	return { database, control, handle };
}

async function retired(api, executor) {
	const error = await rejection(executor.query("SELECT 1"));
	return error instanceof api.SqliteExecutorRetiredError;
}

/**
 * The bun:sqlite sites (bun.ts). With `options.thrown`, the callback of the before-a-statement site
 * catches its failed statement and throws that instead, as a fence hook throws its rejection.
 */
export function bunStateUnknownSites(api, options = {}) {
	return [
		[
			"bun:sqlite at creation (first state read)",
			async () => {
				const { control, handle } = bunHandle();
				control.unreadable = true;
				let error;
				try {
					api.createBunSqliteExecutor(() => handle);
				} catch (caught) {
					error = caught;
				}
				control.unreadable = false;
				let again;
				try {
					api.createBunSqliteExecutor(() => handle);
				} catch (caught) {
					again = caught;
				}
				return {
					error,
					readError: control.readError,
					sent: control.sent,
					retired: again instanceof api.SqliteExecutorRetiredError,
					open: false,
				};
			},
		],
		...["query()", "transaction()"].map((entry) => [
			`bun:sqlite when a ${entry} call's turn comes`,
			async () => {
				const { database, control, handle } = bunHandle();
				const executor = api.createBunSqliteExecutor(() => handle);
				const mark = control.sent.length;
				control.unreadable = true;
				const error = await rejection(
					entry === "query()"
						? executor.query("SELECT 1")
						: executor.transaction({ behavior: "immediate" }, async () => "never"),
				);
				control.unreadable = false;
				const sent = control.sent.slice(mark);
				const result = {
					error,
					readError: control.readError,
					sent,
					retired: await retired(api, executor),
					open: database.inTransaction,
				};
				await executor.close();
				return result;
			},
		]),
		[
			"bun:sqlite before one of Rolebook's own statements in transaction()",
			async () => {
				const { database, control, handle } = bunHandle();
				const executor = api.createBunSqliteExecutor(() => handle);
				const mark = control.sent.length;
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO t VALUES (1)");
						control.unreadable = true;
						const failed = await rejection(tx.query("INSERT INTO t VALUES (2)"));
						throw options.thrown ?? failed;
					}),
				);
				control.unreadable = false;
				const result = {
					error,
					readError: control.readError,
					sent: control.sent.slice(mark),
					retired: await retired(api, executor),
					open: database.inTransaction,
				};
				database.exec("ROLLBACK");
				await executor.close();
				return result;
			},
		],
		[
			"bun:sqlite before COMMIT",
			async () => {
				const { database, control, handle } = bunHandle();
				const executor = api.createBunSqliteExecutor(() => handle);
				const mark = control.sent.length;
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO t VALUES (1)");
						control.unreadable = true;
						return "done";
					}),
				);
				control.unreadable = false;
				const result = {
					error,
					readError: control.readError,
					sent: control.sent.slice(mark),
					retired: await retired(api, executor),
					open: database.inTransaction,
				};
				database.exec("ROLLBACK");
				await executor.close();
				return result;
			},
		],
	];
}

/** A libSQL client on a file of its own, whose transactions' `closed` reads throw on cue. */
async function libsqlClient(api, directory, name) {
	const url = `file:${join(directory, `${name}.db`)}`;
	const setup = api.createClient({ url });
	await setup.execute("CREATE TABLE t (x INTEGER)");
	setup.close();
	const client = api.createClient({ url });
	const control = { closed: undefined, readError: readFailure(), sent: [], transaction: undefined };
	const bind = (target, key) => {
		const item = Reflect.get(target, key);
		return typeof item === "function" ? item.bind(target) : item;
	};
	const kept = new Proxy(client, {
		get(target, key) {
			if (key === "execute")
				return (statement) => {
					control.sent.push(`client: ${typeof statement === "string" ? statement : statement.sql}`);
					return target.execute(statement);
				};
			if (key !== "transaction") return bind(target, key);
			return async (mode) => {
				control.sent.push(`client.transaction(${mode})`);
				const transaction = await target.transaction(mode);
				control.transaction = transaction;
				return new Proxy(transaction, {
					get(tx, property) {
						if (property === "closed") return control.closed ? control.closed() : tx.closed;
						if (["execute", "commit", "rollback", "close"].includes(property))
							return (...args) => {
								const sql = args[0];
								control.sent.push(
									property === "execute"
										? typeof sql === "string"
											? sql
											: sql.sql
										: property.toUpperCase(),
								);
								return tx[property](...args);
							};
						return bind(tx, property);
					},
				});
			};
		},
	});
	return { client, control, executor: api.createLibsqlExecutor(() => kept) };
}

/** The libSQL sites (libsql.ts). Needs `createLibsqlExecutor` and `createClient` in `api`. */
export function libsqlStateUnknownSites(api) {
	const site = (name, unreadable, operation) => [
		name,
		async () => {
			const directory = mkdtempSync(join(tmpdir(), "rolebook-state-unknown-"));
			try {
				const { client, control, executor } = await libsqlClient(api, directory, "site");
				const readError = unreadable === "throws" ? control.readError : undefined;
				const arm = (skip = 0) => {
					control.closed = () => {
						if (skip-- > 0) return control.transaction.closed;
						control.closed = undefined;
						if (unreadable === "throws") throw control.readError;
						return "no";
					};
				};
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, (tx) => operation(tx, arm)),
				);
				control.closed = undefined;
				const open = control.transaction ? !control.transaction.closed : false;
				const result = {
					error,
					readError,
					sent: [...control.sent],
					retired: await retired(api, executor),
					open,
				};
				control.transaction?.close();
				client.close();
				return result;
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	];
	return [
		site(
			"libSQL before one of Rolebook's own statements in transaction()",
			"throws",
			async (tx, arm) => {
				await tx.query("INSERT INTO t VALUES (1)");
				arm();
				await tx.query("INSERT INTO t VALUES (2)");
			},
		),
		site(
			"libSQL before one of Rolebook's own statements, `closed` not a boolean",
			"not a boolean",
			async (tx, arm) => {
				await tx.query("INSERT INTO t VALUES (1)");
				arm();
				await tx.query("INSERT INTO t VALUES (2)");
			},
		),
		site("libSQL after a successful statement", "throws", async (tx, arm) => {
			arm(1);
			await tx.query("INSERT INTO t VALUES (1)");
		}),
		site("libSQL before COMMIT", "throws", async (tx, arm) => {
			await tx.query("INSERT INTO t VALUES (1)");
			arm();
			return "done";
		}),
	];
}
