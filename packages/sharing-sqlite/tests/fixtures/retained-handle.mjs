/**
 * FAULT INJECTION ONLY: this helper breaks Rolebook's one-connection rule on purpose.
 *
 * Only Rolebook's executor may run statements on its connection, and a factory must open a
 * connection that nothing else holds. A test that must prove the executor's checks (a foreign
 * COMMIT or ROLLBACK, a failing ROLLBACK, SQLite's own rollback, a statement that fails on cue)
 * needs to reach that connection from outside, so it hands the executor a factory returning a
 * handle the test keeps. The executor cannot detect this; that is exactly why applications must
 * never do it. Never copy this pattern into docs, examples, recipes or skills.
 *
 * `database` is a bun:sqlite `Database` or a wrapper of the same shape. `hooks.prepare(sql)` runs
 * before each statement is prepared: it may throw, return a replacement statement, or return
 * undefined to prepare the real one. `hooks.inTransaction(read)` replaces each read of the
 * transaction flag: it may throw, or call `read()` for the real value. The returned handle closes
 * `database` on `close()`.
 */
export function retainedHandleForFaultInjection(database, hooks = {}) {
	return {
		prepare(sql) {
			const replacement = hooks.prepare?.(sql);
			return replacement ?? database.prepare(sql);
		},
		get inTransaction() {
			const read = () => database.inTransaction;
			return hooks.inTransaction ? hooks.inTransaction(read) : read();
		},
		close() {
			database.close?.();
		},
	};
}
