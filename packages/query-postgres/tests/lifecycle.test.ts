import { expect, test } from "bun:test";
import type { Pool } from "pg";
import { registerQuerySource } from "../src/index.js";
import { registerSnapshot } from "../src/lease.js";
import { quote } from "../src/sql.js";
import { ListError, type QueryLease } from "../src/types.js";
import { col } from "./fixtures.js";
import { authority, config, context, instrument, readMembers, tables } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

test("failure-atomicity: checkout failure exposes no driver details", async () => {
	const pool = {
		connect() {
			throw Error("driver detail");
		},
	} as unknown as Pool;
	await expect(registerSnapshot(config("app", pool))).rejects.toMatchObject({
		code: "TRANSACTION_FAILED",
		message: "TRANSACTION_FAILED",
	});
});

postgres(
	"lease-lifetime: overlap, floating and failed reads drain before rollback",
	async ({ admin, schema, pool }) => {
		await admin.query(tables);
		for (const mode of [
			"return",
			"throw",
			"overlap",
			"overlap-and-drop",
			"driver",
			"wire",
			"arity",
			"format",
			"malformed",
			"swallow",
		]) {
			const gate = Promise.withResolvers<undefined>(),
				started = Promise.withResolvers<undefined>();
			let reads = 0,
				pendingAtRollback = false,
				inFlight = false,
				late: QueryLease | undefined;
			const driver = instrument(pool, async (sql, _client, send) => {
				if (sql === "ROLLBACK") pendingAtRollback = inFlight;
				if (!sql.includes("LIMIT 4097")) return send();
				reads++;
				inFlight = true;
				started.resolve(undefined);
				try {
					await gate.promise;
					if (mode === "driver" || mode === "swallow") throw Error("database detail");
					const result = await send();
					if (mode === "wire") return { ...result, rows: [[false, null]], rowCount: 1 };
					if (mode === "arity") return { ...result, rows: [[]], rowCount: 1 };
					if (mode === "format") result.fields[0].format = "binary";
					if (mode === "malformed") result.rowCount = 1;
					return result;
				} finally {
					inFlight = false;
				}
			});
			const run = await registerQuerySource(
				config(schema, driver.pool, async (lease) => {
					late = lease;
					const first = readMembers(lease);
					if (mode === "throw") throw Error("resolver detail");
					if (mode === "overlap-and-drop") void readMembers(lease);
					if (mode === "overlap") {
						await readMembers(lease).catch(() => {});
						await first;
					}
					if (["swallow", "wire", "arity", "format", "malformed"].includes(mode)) {
						await first.catch(() => {});
						await readMembers(lease).catch(() => {});
					}
					return authority();
				}),
			);

			const attempt = run.pageWithTotal({ context, size: 1 });
			try {
				await Promise.race([started.promise, attempt]);
				expect(driver.releases).toHaveLength(1);
				expect(driver.log.at(-1)).toContain("LIMIT 4097");
			} finally {
				gate.resolve(undefined);
			}
			const dbFailure = ["swallow", "driver", "wire", "arity", "format", "malformed"].includes(
				mode,
			);
			await expect(attempt).rejects.toThrow(dbFailure ? "TRANSACTION_FAILED" : "AUTHORITY_INVALID");
			expect(driver.log.some((sql) => sql.includes(" AS r WHERE "))).toBe(false);
			expect(reads).toBe(1);
			expect(pendingAtRollback).toBe(false);
			expect(driver.log.at(-1)).toBe("ROLLBACK");
			expect(driver.releases).toEqual([
				{ destroy: false, pending: 0, listeners: 0 },
				{ destroy: dbFailure, pending: 0, listeners: 0 },
			]);
			if (!late) throw Error("resolver did not run");
			await expect(readMembers(late)).rejects.toThrow("LEASE_CLOSED");
			expect(driver.log.at(-1)).toBe("ROLLBACK");
		}
	},
);

postgres(
	"failure-atomicity: registration and use classify admission failures and recheck before resolving",
	async ({ admin, schema, pool }) => {
		const driver = instrument(pool);
		let calls = 0;
		const opts = config(schema, driver.pool, async () => {
			calls++;
			return authority();
		});
		await expect(registerSnapshot(opts)).rejects.toThrow("SOURCE_INVALID");
		await admin.query(tables);
		const run = await registerSnapshot(opts);
		await admin.query("alter table members drop column doc");
		await expect(run(context, async () => 0)).rejects.toThrow("SOURCE_CHANGED");
		await admin.query("drop table documents");
		await expect(run(context, async () => 0)).rejects.toThrow("SOURCE_CHANGED");
		expect(calls).toBe(0);
		expect(driver.releases).toHaveLength(4);
		expect(driver.releases.every((r) => !r.destroy && !r.pending && !r.listeners)).toBe(true);
	},
);

postgres(
	"failure-atomicity: every preamble result, catalog, scan, commit, rollback and idle failure closes exactly once",
	async ({ admin, schema, pool }) => {
		await admin.query(tables);
		for (const fault of [
			"begin",
			"set",
			"lock",
			"catalog",
			"scan",
			"commit",
			"commit-lost",
			"commit-tag",
			"rollback",
			"rollback-tag",
			"idle",
			"commit-event",
			"rollback-event",
			"work",
		]) {
			let armed = false;
			const driver = instrument(pool, async (sql, client, send) => {
				if (!armed) return send();
				if (sql.startsWith("BEGIN") && ["begin", "set", "lock"].includes(fault)) {
					const results = await send();
					results[fault === "begin" ? 0 : fault === "set" ? 2 : 5].command = "unexpected";
					return results;
				}
				if (sql.includes("WITH RECURSIVE") && fault === "catalog") throw Error("catalog details");
				if (sql === "COMMIT" && fault === "commit") throw Error("details");
				if (sql === "ROLLBACK" && fault === "rollback") throw Error("details");
				const result = await send();
				if (sql === "COMMIT" && fault === "commit-lost") throw Error("lost acknowledgement");
				if (sql === "COMMIT" && fault === "commit-tag") return { command: "ROLLBACK" };
				if (sql === "ROLLBACK" && fault === "rollback-tag") return { command: "COMMIT" };
				if (
					(sql === "COMMIT" && fault === "commit-event") ||
					(sql === "ROLLBACK" && fault === "rollback-event") ||
					(sql === "select 1" && fault === "idle")
				)
					client.emit("error", Error("connection detail"));
				return result;
			});
			const run = await registerSnapshot(config(schema, driver.pool));
			armed = true;
			let exposed = 0;
			const attempt = run(context, async ({ client }) => {
				const buffered = { keys: ["private"], total: 1n };
				await client.query("select 1");
				if (fault === "scan") await client.query("select 1/0");
				if (fault.startsWith("rollback") || fault === "work")
					throw new ListError("RESOURCE_INVALID");
				return buffered;
			}).then((value) => {
				exposed++;
				return value;
			});
			const code = fault === "work" ? "RESOURCE_INVALID" : "TRANSACTION_FAILED";
			await expect(attempt).rejects.toMatchObject({ code, message: code });
			expect(exposed).toBe(0);
			expect(driver.connects).toBe(2);
			expect(driver.log.at(-1)).toBe("ROLLBACK");
			expect(driver.releases).toEqual([
				{ destroy: false, pending: 0, listeners: 0 },
				{ destroy: fault !== "work", pending: 0, listeners: 0 },
			]);
		}
	},
);

postgres(
	"failure-atomicity: quarantine a non-idle checkout, fail closed on release, never retry",
	async ({ admin, schema, pool }) => {
		await admin.query(tables);
		for (const dirty of [true, false]) {
			let releases = 0;
			const wrapped = {
				async connect() {
					const client = await pool.connect();
					if (dirty) await client.query("BEGIN");
					const release = client.release.bind(client);
					client.release = (destroy) => {
						releases++;
						expect(destroy).toBe(dirty);
						release(destroy);
						if (!dirty) throw Error("release detail");
					};
					return client;
				},
			} as unknown as Pool;
			await expect(registerSnapshot(config(schema, wrapped))).rejects.toThrow("TRANSACTION_FAILED");
			expect(releases).toBe(1);
		}
	},
);

postgres(
	"lease-lifetime: tenant must fit the authority codec before scheduling its read",
	async ({ admin, schema, pool }) => {
		await admin.query(
			`${tables};alter table members alter column tenant type bigint using tenant::bigint`,
		);
		const driver = instrument(pool);
		const opts = config(schema, driver.pool, async (lease) => {
			await readMembers(lease);
			return authority();
		});
		const members = opts.authorityTables[0];
		if (!members) throw Error("fixture");
		members.tenant = col("tenant", "int8");
		const run = await registerSnapshot(opts);
		await expect(run(context, async () => 0)).rejects.toThrow("AUTHORITY_INVALID");
		expect(driver.log.some((sql) => sql.includes("LIMIT 4097"))).toBe(false);
	},
);

postgres(
	"failure-atomicity: revoked SELECT on a mapped column fails at admission",
	async ({ admin, reader, pool, schema }) => {
		await admin.query(tables);
		const {
			rows: [role],
		} = await reader.query("select current_user as name");
		const driver = instrument(pool);
		let calls = 0;
		const opts = config(schema, driver.pool, async () => {
			calls++;
			return authority();
		});
		const run = await registerSnapshot(opts);
		const user = quote(role.name);
		await admin.query(
			`revoke select on members from ${user}; grant select(tenant,person) on members to ${user}`,
		);
		await expect(run(context, async () => 0)).rejects.toThrow("SOURCE_CHANGED");
		await expect(registerSnapshot(opts)).rejects.toThrow("SOURCE_INVALID");
		expect(calls).toBe(0);
		expect(driver.releases).toHaveLength(3);
	},
);

postgres(
	"failure-atomicity: idle error between resolver reads stops database traffic",
	async ({ admin, schema, pool }) => {
		await admin.query(tables);
		let reads = 0;
		const driver = instrument(pool, async (sql, client, send) => {
			const result = await send();
			if (sql.includes("LIMIT 4097")) {
				reads++;
				client.emit("error", Error("idle client error"));
			}
			return result;
		});
		const run = await registerSnapshot(
			config(schema, driver.pool, async (lease) => {
				await readMembers(lease);
				await readMembers(lease).catch(() => {});
				return authority();
			}),
		);
		await expect(run(context, async () => 0)).rejects.toThrow("TRANSACTION_FAILED");
		expect(reads).toBe(1);
		expect(driver.releases).toEqual([
			{ destroy: false, pending: 0, listeners: 0 },
			{ destroy: true, pending: 0, listeners: 0 },
		]);
	},
);

postgres(
	"failure-atomicity: qualified enum reads require USAGE on the base enum schema",
	async ({ admin, reader, pool, schema, other }) => {
		const {
			rows: [role],
		} = await reader.query("select current_user as name");
		const user = quote(role.name);
		await admin.query(`${tables};
   create type ${other}.state as enum ('open');
   create domain local_state as ${other}.state;
   alter table members add column state local_state;
   insert into members values ('a','u','d','open');
   revoke usage on schema ${other} from ${user}`);
		const driver = instrument(pool);
		let calls = 0;
		const opts = config(schema, driver.pool, async (lease) => {
			calls++;
			const rows = await readMembers(lease);
			expect(rows[0]?.state).toBe("open");
			return authority();
		});
		const members = opts.authorityTables[0];
		if (!members) throw Error("fixture");
		members.columns.push(col("state", "enum"));
		await expect(registerSnapshot(opts)).rejects.toThrow("SOURCE_INVALID");
		await admin.query(`grant usage on schema ${other} to ${user}`);
		const run = await registerSnapshot(opts);
		await run(context, async () => 0);
		await admin.query(`revoke usage on schema ${other} from ${user}`);
		await expect(run(context, async () => 0)).rejects.toThrow("SOURCE_CHANGED");
		expect(calls).toBe(1);
		expect(driver.log.filter((sql) => sql.includes("LIMIT 4097"))).toHaveLength(1);
	},
);

postgres(
	"public failure-atomicity: reject buffered grants on second batch, idle, rollback or commit failure",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`${tables};insert into documents select 'a',lpad(i::text,3,'0') from generate_series(1,140)i`,
		);
		for (const fault of ["scan", "idle", "rollback", "commit", "lost"]) {
			let batches = 0,
				armed = false;
			const driver = instrument(pool, async (sql, client, send) => {
				if (!armed) return send();
				if (sql.includes(" AS r WHERE ") && ++batches === 2) {
					if (fault === "scan" || fault === "rollback") throw Error("scan detail");
					if (fault === "idle") client.emit("error", Error("idle detail"));
				}
				if (sql === "ROLLBACK" && fault === "rollback") throw Error("rollback detail");
				if (sql === "COMMIT" && fault === "commit") throw Error("commit detail");
				const result = await send();
				if (sql === "COMMIT" && fault === "lost") throw Error("lost acknowledgement");
				return result;
			});
			const run = await registerQuerySource(
				config(schema, driver.pool, async () => authority(["001", "140"])),
			);
			armed = true;
			await expect(run.pageWithTotal({ context, size: 1 })).rejects.toMatchObject({
				code: "TRANSACTION_FAILED",
				message: "TRANSACTION_FAILED",
			});
			expect(batches).toBe(2);
			expect(driver.log.at(-1)).toBe("ROLLBACK");
			expect(driver.releases).toEqual([
				{ destroy: false, pending: 0, listeners: 0 },
				{ destroy: true, pending: 0, listeners: 0 },
			]);
		}
	},
);
