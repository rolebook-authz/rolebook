/**
 * What the shared-connection guard costs a command (`grantRole`) and a read (`authorize()`).
 *
 * Run: bun bench/shared-connection-guard.bench.ts [operations per round] [rounds]
 *
 * One application connection to a file database in WAL mode in `$TMPDIR`, given to
 * `createBunSqliteExecutor(database)`, as in shared-connection-guard.test.ts. Modes, interleaved
 * round by round so drift hits each alike:
 *   off        guardSharedConnection: false (1.2.1 behavior)
 *   on         the guard as shipped (the default)
 *   prototype  the guard's first, unoptimized form: switch query_only off and on around every
 *              statement, reads included, with no read-back (kept only to measure the tuning)
 * Each round: fresh database, N members, N `grantRole` commands to distinct members, then N
 * `authorize()` calls. Reports the median over rounds of the mean microseconds per operation.
 * Hardware-sensitive evidence, not a test; CI does not run it.
 */
import type { Database } from "bun:sqlite";
import { cpus, platform, release } from "node:os";
import type { BunSqliteDatabaseLike } from "../src/bun.js";
import { applyResourceSharingMigrations } from "../src/index.js";
import { OWNER, openWorld, resource, TENANT } from "../tests/shared-connection-world.js";

const operations = Number(process.argv[2] ?? 300);
const rounds = Number(process.argv[3] ?? 7);

type Mode = "off" | "on" | "prototype";

/** The design's prototype: a wrapper that switches around every statement on the connection. */
function prototypeGuard(handle: BunSqliteDatabaseLike, raw: Database): BunSqliteDatabaseLike {
	return {
		prepare(sql) {
			const statement = handle.prepare(sql);
			const guarded = <T>(step: () => T): T => {
				raw.run("PRAGMA query_only = OFF");
				try {
					return step();
				} finally {
					if (raw.inTransaction) raw.run("PRAGMA query_only = ON");
				}
			};
			return {
				get columnNames() {
					return statement.columnNames;
				},
				all: (...values) => guarded(() => statement.all(...values)),
				run: (...values) => guarded(() => statement.run(...values)),
				finalize: () => statement.finalize?.(),
			};
		},
		get inTransaction() {
			return handle.inTransaction;
		},
	};
}

async function round(mode: Mode) {
	const world =
		mode === "prototype"
			? openWorld({ guardSharedConnection: false }, prototypeGuard)
			: openWorld({ guardSharedConnection: mode === "on" });
	try {
		await applyResourceSharingMigrations(world.executor, resource);
		world.raw.run("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p1', 'v1')", [
			TENANT,
		]);
		await world.adapter.initializeResource({
			tenantId: TENANT,
			resourceId: "p1",
			owner: OWNER,
			actor: OWNER,
			occurredAt: new Date(),
		});
		for (let i = 0; i < operations; i += 1)
			world.raw.run("INSERT INTO member VALUES (?, ?)", [TENANT, `m-${i}`]);
		const tenant = world.tenant();
		const statementsBefore = world.controls.statements.length;
		let started = performance.now();
		for (let i = 0; i < operations; i += 1) {
			const result = await tenant.execute({
				kind: "grantRole",
				resource: { type: "project", id: "p1" },
				subject: { type: "user", id: `m-${i}` },
				role: "viewer",
				idempotencyKey: `k-${i}`,
			});
			if (!result.ok) throw new Error(JSON.stringify(result));
		}
		const command = ((performance.now() - started) / operations) * 1000;
		const statements = (world.controls.statements.length - statementsBefore) / operations;
		started = performance.now();
		for (let i = 0; i < operations; i += 1) {
			const decision = await tenant.authorize({
				resource: { type: "project", id: "p1" },
				action: "read",
			});
			if (!decision.allowed) throw new Error(JSON.stringify(decision));
		}
		const authorize = ((performance.now() - started) / operations) * 1000;
		if (world.queryOnly() !== 0) throw new Error("query_only stayed on");
		return { command, authorize, statements };
	} finally {
		world.dispose();
	}
}

const median = (values: number[]) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};

const modes: Mode[] = ["off", "on", "prototype"];
const samples = new Map(modes.map((mode) => [mode, [] as Awaited<ReturnType<typeof round>>[]]));
await round("off"); // warm-up
for (let r = 0; r < rounds; r += 1)
	for (const mode of modes) samples.get(mode)?.push(await round(mode));

const summary = Object.fromEntries(
	modes.map((mode) => {
		const list = samples.get(mode) ?? [];
		return [
			mode,
			{
				commandMicros: Math.round(median(list.map((s) => s.command))),
				authorizeMicros: Math.round(median(list.map((s) => s.authorize))),
				statementsPerCommand: Math.round(median(list.map((s) => s.statements))),
			},
		];
	}),
);
const off = summary.off as { commandMicros: number; authorizeMicros: number };
const percent = (value: number, base: number) => `${(((value - base) / base) * 100).toFixed(1)}%`;
console.log(
	JSON.stringify(
		{
			environment: {
				bun: Bun.version,
				platform: `${platform()} ${release()}`,
				cpu: cpus()[0]?.model,
				operations,
				rounds,
			},
			summary,
			overheadVsOff: Object.fromEntries(
				(["on", "prototype"] as const).map((mode) => {
					const entry = summary[mode] as { commandMicros: number; authorizeMicros: number };
					return [
						mode,
						{
							command: percent(entry.commandMicros, off.commandMicros),
							authorize: percent(entry.authorizeMicros, off.authorizeMicros),
						},
					];
				}),
			),
		},
		null,
		2,
	),
);
