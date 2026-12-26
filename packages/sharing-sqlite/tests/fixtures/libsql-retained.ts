import { type Client, createClient } from "@libsql/client";
import { createLibsqlExecutor } from "../../src/libsql.js";

type LibsqlTransaction = Awaited<ReturnType<Client["transaction"]>>;
type Statement = string | { readonly sql: string };

const sqlOf = (statement: Statement) => (typeof statement === "string" ? statement : statement.sql);

/**
 * FAULT INJECTION: a libSQL client whose transaction objects the test keeps, every call recorded in
 * `calls` (client statements as `client: <sql>`, transaction statements as `tx: <sql>`, and
 * `tx.commit` / `tx.rollback` / `tx.close`). `control` replaces one behavior: `readClosed` the transaction's
 * `closed`, `commit` and `rollback` the transaction's (each given the real one to call or not), and
 * `execute` the client's own execute(). `begin` replaces client.transaction(), and `statement` a
 * statement of the transaction, given `end` to roll the transaction back underneath it. `readClosed` is given the real read. It keeps the executor's client, which breaks rule 1 on
 * purpose; never copy it.
 */
export function retainedLibsql(url: string) {
	const client = createClient({ url });
	const transactions: LibsqlTransaction[] = [];
	const calls: string[] = [];
	const control: {
		readClosed?: ((read: () => boolean) => unknown) | undefined;
		commit?: ((commit: () => Promise<void>) => Promise<void>) | undefined;
		rollback?: ((rollback: () => Promise<void>) => Promise<void>) | undefined;
		execute?: ((sql: string, execute: () => Promise<unknown>) => Promise<unknown>) | undefined;
		begin?: (() => Promise<never>) | undefined;
		statement?:
			| ((sql: string, execute: () => Promise<unknown>, end: () => void) => Promise<unknown>)
			| undefined;
	} = {};
	const wrapped = new Proxy(client, {
		get(target, key) {
			if (key === "execute")
				return (statement: Statement) => {
					const sql = sqlOf(statement);
					calls.push(`client: ${sql}`);
					const execute = () => target.execute(statement as never);
					return control.execute ? control.execute(sql, execute) : execute();
				};
			if (key === "transaction")
				return async (mode: "write" | "deferred") => {
					calls.push(`client.transaction(${mode})`);
					if (control.begin) return control.begin();
					const transaction = await target.transaction(mode);
					transactions.push(transaction);
					return new Proxy(transaction, {
						get(inner, property) {
							if (property === "closed")
								return control.readClosed ? control.readClosed(() => inner.closed) : inner.closed;
							if (property === "close")
								return () => {
									calls.push("tx.close");
									inner.close();
								};
							if (property === "execute")
								return (statement: Statement) => {
									const sql = sqlOf(statement);
									calls.push(`tx: ${sql}`);
									const execute = () => inner.execute(statement as never);
									if (!control.statement) return execute();
									// The local client runs a statement within the call.
									return control.statement(sql, execute, () => void inner.execute("ROLLBACK"));
								};
							if (property === "commit")
								return () => {
									calls.push("tx.commit");
									const commit = () => inner.commit();
									return control.commit ? control.commit(commit) : commit();
								};
							if (property === "rollback")
								return () => {
									calls.push("tx.rollback");
									const rollback = () => inner.rollback();
									return control.rollback ? control.rollback(rollback) : rollback();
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
	return {
		client,
		calls,
		control,
		executor: createLibsqlExecutor(() => wrapped),
		current: () => transactions.at(-1),
		/** Ends whatever the test left open and closes the kept client. */
		dispose() {
			const last = transactions.at(-1);
			try {
				last?.close();
			} catch {
				// Already ended.
			}
			client.close();
		},
	};
}
