/**
 * What `audit.list` answers when a call fails: a fixed code, one result frame, nothing of the caught
 * value anywhere, and a connector that goes on.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSigningKeyPair } from "@rolebook/connector-protocol";
import { auditList } from "../src/audit-read.js";
import { CallTimedOut } from "../src/bound.js";
import { resolveOptions } from "../src/options.js";
import { openFileWorld } from "./audit-read-file-world.js";
import {
	altered,
	auditScenario,
	auditScenarioIn,
	type AuditScenario,
	BUSY,
	CONSOLE,
	CURSOR,
	FAILED,
	many,
	moved,
	openSqliteWorld,
	OTHER_TENANT,
	RANGE,
	readerOf,
	type ResultFrame,
	refusalOf,
	row,
	shown,
	T0,
	TENANT,
	timers,
	unhandled,
	withAudit,
	written,
} from "./audit-read-fixture.js";
import { DISABLED_TENANT, ENVIRONMENT, schema, SERVICE_KEY } from "./fixture.js";

const BAD_ROW = { code: "INTERNAL", retryable: false, details: { code: "INVALID_AUDIT_ROW" } };
const CONTRACT = { code: "INTERNAL", retryable: false };
const ENCODING = {
	code: "UNSUPPORTED_COMMAND",
	retryable: false,
	details: { code: "DATABASE_ENCODING" },
};
const coded = (code: string, values: object = {}) =>
	Object.assign(new Error("driver"), { code }, values);
const reasons = (s: AuditScenario) => s.events("audit_read").map((event) => event.reason);
const outcomes = (s: AuditScenario) =>
	s.events("command").map(({ outcome, code }) => (code ? `${outcome} ${code}` : outcome));
/** Text as the SQLite reader selects it. */
const hex = (text: string) => Buffer.from(text).toString("hex");
const throwing = (get: () => unknown) => ({ get, enumerable: true });
function boom(): never {
	throw new Error("trap");
}
const everyTrap = () =>
	new Proxy(
		{},
		Object.fromEntries(
			Reflect.ownKeys(Reflect).map((name) => [name, boom]),
		) as ProxyHandler<object>,
	);
const revoked = () => {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
};
/** Values that break a careless `catch`. */
const HOSTILE: readonly (readonly [string, () => unknown])[] = [
	["a throwing code", () => Object.defineProperty({}, "code", throwing(boom))],
	[
		"a throwing cause",
		() => Object.defineProperty({ code: "SQLITE_BUSY" }, "cause", throwing(boom)),
	],
	["a throwing proxy", everyTrap],
	["a revoked proxy", revoked],
	["a symbol", () => Symbol("reason")],
];

/** The command failed as expected, and left nothing behind: it runs again, and so does another. */
async function recovers(s: AuditScenario, id: string, mend: () => void) {
	expect(s.results(id)).toHaveLength(1);
	mend();
	expect((await s.resend(id)).ok).toBe(true);
	expect((await s.list()).ok).toBe(true);
	expect(s.events("disconnected")).toEqual([]);
	s.clock.ms += 3_000;
}

describe("a row that cannot be released", () => {
	// Test 46.
	test.each([
		["an unknown action", { action: "unknown" }],
		["an ID over Sharing's bound", { resourceId: "x".repeat(129) }],
	])("fails the page: %s", (_name, values) =>
		withAudit({ rows: [row(0), row(1, values), row(2)] }, async (s) => {
			expect(refusalOf(await s.list())).toEqual(BAD_ROW);
			expect(reasons(s)).toEqual(["invalid_audit_row"]);
			expect(s.world.tap.attempts).toBe(1);
			expect(s.frames().filter((frame) => frame.type === "command.result")).toHaveLength(1);
		}),
	);

	// Test 47.
	test("fails the page when the source breaks its contract", () =>
		withAudit({ rows: many(3) }, async (s) => {
			for (const change of [
				(rows: readonly object[]) => rows.toReversed(),
				(rows: readonly object[]) => [rows[0], rows[0]],
				(rows: readonly object[]) => [...rows, ...rows, ...rows],
			]) {
				s.world.tap.rows = change as never;
				expect(refusalOf(await s.list())).toEqual(CONTRACT);
			}
			expect(reasons(s)).toEqual(Array.from({ length: 3 }, () => "reader_contract"));
			expect(s.world.tap.attempts).toBe(3);
		}));

	// Test 73.
	test("counts the row after the page only for its tenant", () =>
		withAudit({ rows: many(5) }, async (s) => {
			const foreign = (values: object) => (rows: readonly object[]) =>
				rows.map((stored, index) => (index === 2 ? { ...stored, ...values } : stored));
			s.world.tap.rows = foreign({ tenantId: hex(OTHER_TENANT) }) as never;
			expect(refusalOf(await s.list({ limit: 2 }))).toEqual(CONTRACT);
			expect(reasons(s)).toEqual(["reader_contract"]);
			expect(s.world.tap.attempts).toBe(1);
			s.world.tap.rows = foreign({ action: hex("unknown") }) as never;
			const page = await s.page({ limit: 2 });
			expect(shown(page)).toEqual([4, 3]);
			s.world.tap.rows = ((rows: readonly object[]) =>
				rows.map((stored, index) =>
					index === 0 ? { ...stored, action: hex("unknown") } : stored,
				)) as never;
			const next = await s.list({ limit: 2, cursor: page.nextCursor as string });
			expect(refusalOf(next)).toEqual(BAD_ROW);
		}));
});

// Test 48; the PostgreSQL cases are in audit-read-postgres.test.ts.
test("a UTF-16 database is refused by the reader's mark, and as a failure without it", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-utf16-"));
	try {
		const path = join(directory, "app.sqlite");
		const db = new Database(path);
		db.exec("PRAGMA encoding = 'UTF-16le'; CREATE TABLE first_page (id TEXT)");
		expect(db.query("PRAGMA encoding").get()).toEqual({ encoding: "UTF-16le" });
		db.close();
		const s = await auditScenario({ path });
		try {
			const messages: string[] = [];
			s.world.tap.rejection = (error) => {
				messages.push((error as Error).message);
				return error;
			};
			expect(refusalOf(await s.list())).toEqual(ENCODING);
			s.world.tap.rejection = (error) => {
				messages.push("wrapped by the host");
				return new Error("wrapped by the host", { cause: error });
			};
			expect(refusalOf(await s.list())).toEqual(FAILED);
			expect(reasons(s)).toEqual(["unsupported_database", "read_failed"]);
			expect(messages).toHaveLength(2);
			for (const message of messages) expect(JSON.stringify(s.log)).not.toContain(message);
		} finally {
			await s.dispose();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

const SENTINEL = "sentinel-7f3a";
const leaky = () => {
	const error = new Error(`message ${SENTINEL}`, { cause: new Error(`cause ${SENTINEL}`) });
	error.stack = `stack ${SENTINEL}`;
	const names = ["detail", "where", "query", "parameters", "own"];
	return Object.assign(
		error,
		Object.fromEntries(names.map((name) => [name, `${name} ${SENTINEL}`])),
	);
};

describe("nothing of a caught value leaves", () => {
	// Test 49.
	test("from the database", () =>
		withAudit({ rows: many(3) }, async (s) => {
			const text = await written(async () => {
				s.world.tap.before = () => {
					throw leaky();
				};
				expect(refusalOf(await s.list())).toEqual(FAILED);
			});
			expect(text).not.toContain(SENTINEL);
			expect(JSON.stringify(s.log)).not.toContain(SENTINEL);
			expect(reasons(s)).toEqual(["read_failed"]);
			expect(outcomes(s)).toEqual(["failed INTERNAL"]);
		}));

	// Test 85.
	test("from the host, and no stored event ID", () =>
		withAudit(
			{
				rows: many(3, (i) =>
					row(i, { eventId: `event_${SENTINEL}_${i}`, idempotencyKey: SENTINEL }),
				),
			},
			async (s) => {
				const text = await written(async () => {
					for (const name of ["enabled", "authorize"] as const) {
						const before = s.host[name];
						s.host[name] = () => {
							throw leaky();
						};
						expect(refusalOf(await s.list())).toEqual(FAILED);
						s.host[name] = before as never;
					}
					expect((await s.page({ limit: 1 })).nextCursor).toBeString();
				});
				expect(text).not.toContain(SENTINEL);
				expect(JSON.stringify(s.log)).not.toContain(SENTINEL);
				expect(reasons(s)).toEqual([]);
			},
		));
});

describe("the reader's rejection", () => {
	// Tests 50 and 51.
	const values: readonly (readonly [string, () => unknown])[] = [
		["text", () => "text"],
		["undefined", () => undefined],
		["null", () => null],
		["a number", () => 42],
		["a frozen object", () => Object.freeze({})],
		["the code of a Sharing error without its brand", () => coded("INVALID_AUDIT_ROW")],
		// Test 52.
		["a connection error", () => coded("ECONNRESET")],
		...HOSTILE,
	];
	test.each(values)("may be %s", (_name, value) =>
		withAudit({ rows: many(2) }, async (s) => {
			const seen = await unhandled(async () => {
				s.world.tap.before = () => {
					throw value();
				};
				const id = await s.send();
				expect(refusalOf(await s.result(id))).toEqual(FAILED);
				expect(reasons(s)).toEqual(["read_failed"]);
				expect(s.world.tap.attempts).toBe(1);
				await recovers(s, id, () => {
					s.world.tap.before = () => undefined;
				});
			});
			expect(seen).toEqual([]);
		}),
	);

	// Test 52, and test 75: a timeout is not tried again.
	test("that comes after commandTimeoutMs is not waited for and not heard", () =>
		withAudit({ rows: many(2), overrides: { commandTimeoutMs: 100 } }, async (s) => {
			const seen = await unhandled(async () => {
				const late = Promise.withResolvers<unknown>();
				s.world.tap.before = () => late.promise;
				const id = await s.send();
				expect(refusalOf(await s.result(id))).toEqual(BUSY);
				expect(s.world.tap.attempts).toBe(1);
				late.reject(leaky());
				await s.settle();
				expect(s.world.tap.attempts).toBe(1);
				expect(reasons(s)).toEqual([]);
				await recovers(s, id, () => {
					s.world.tap.before = () => undefined;
				});
			});
			expect(seen).toEqual([]);
		}));

	test("that is a call's timeout is not tried again either", () =>
		withAudit({ rows: many(2) }, async (s) => {
			s.world.tap.before = () => {
				throw Object.assign(new CallTimedOut(), { code: "40001" });
			};
			expect(refusalOf(await s.list())).toEqual(BUSY);
			expect(s.world.tap.attempts).toBe(1);
		}));
});

describe("a lost race", () => {
	const RACES = [
		coded("SQLITE_BUSY"),
		coded("SQLITE_BUSY_SNAPSHOT"),
		coded("SQLITE_LOCKED"),
		coded("40001"),
		coded("40P01"),
		coded("ERR_SQLITE_ERROR", { errcode: 5 }),
		coded("ERR_SQLITE_ERROR", { extendedCode: 261 }),
		new Error("wrapped", { cause: coded("SQLITE_BUSY") }),
	];
	const open = (body: (s: AuditScenario, random: { value: () => unknown }) => Promise<void>) => {
		const random: { value: () => unknown } = { value: () => 0 };
		return withAudit(
			{ rows: many(3), overrides: { random: () => random.value() as number } },
			(s) => body(s, random),
		);
	};
	const failing = (s: AuditScenario, times: number, error: unknown = RACES[0]) => {
		s.world.tap.attempts = 0;
		s.world.tap.before = (attempt) => {
			if (attempt <= times) throw error;
		};
	};
	/** The pauses of one command: no wait for a call is as short. */
	const pauses = async (body: () => Promise<void>) => {
		let found: number[] = [];
		await timers(async (records) => {
			await body();
			found = records.map((record) => record.ms).filter((ms) => ms <= 100);
		});
		return found;
	};

	// Test 53.
	test.each(RACES.map((error) => [Bun.inspect(error).split("\n").at(-1) ?? "", error] as const))(
		"is tried again up to three attempts, %#",
		(_name, error) =>
			open(async (s) => {
				failing(s, 1, error);
				expect(shown(await s.page())).toEqual([2, 1, 0]);
				expect(s.world.tap.attempts).toBe(2);
				failing(s, 2, error);
				expect(shown(await s.page())).toEqual([2, 1, 0]);
				expect(s.world.tap.attempts).toBe(3);
				failing(s, 9, error);
				expect(refusalOf(await s.list())).toEqual(BUSY);
				expect(s.world.tap.attempts).toBe(3);
				expect(reasons(s)).toEqual([]);
			}),
	);

	// Tests 53 and 54.
	const RANDOM: readonly (readonly [string, () => unknown, readonly number[]])[] = [
		["0", () => 0, [13, 50]],
		["1", () => 1, [25, 100]],
		["not a number", () => Number.NaN, [25, 100]],
		["7", () => 7, [25, 100]],
		["text", () => "0", [25, 100]],
		["a throw", boom, [25, 100]],
	];
	test.each(RANDOM)("pauses first, with random answering %s", (_name, value, expected) =>
		open(async (s, random) => {
			random.value = value;
			failing(s, 2);
			const taken = await pauses(async () => {
				expect((await s.list()).ok).toBe(true);
			});
			expect(taken).toEqual([...expected]);
		}),
	);

	// Test 55.
	test("with a real writer is waited out, or answered BUSY after three attempts", async () => {
		const world = await openFileWorld({ rollbackJournal: true });
		const s = await auditScenarioIn(world, { rows: many(3) });
		const other = new Database(world.path);
		try {
			expect(other.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
			const direct = () =>
				readerOf(world.sharing).read({
					tenantId: TENANT,
					resourceType: "project",
					range: RANGE,
					order: "asc",
					limit: 10,
				});
			other.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
			const contention = await direct().then(
				() => "read",
				(error: { code?: unknown }) => error.code,
			);
			expect(contention).toBe("SQLITE_BUSY");
			// Held throughout.
			world.tap.attempts = 0;
			let rejections = 0;
			world.tap.rejection = (error) => {
				rejections += 1;
				return error;
			};
			expect(refusalOf(await s.list())).toEqual(BUSY);
			expect(rejections).toBe(3);
			// Released after the first attempt.
			rejections = 0;
			world.tap.rejection = (error) => {
				rejections += 1;
				if (rejections === 1) other.exec("COMMIT");
				return error;
			};
			expect(shown(await s.page())).toEqual([2, 1, 0]);
			expect(rejections).toBe(1);
			expect(world.tap.statements).toHaveLength(1);
		} finally {
			other.close();
			await s.dispose();
		}
	});

	// Test 91.
	test("does not happen beside a writer in WAL mode", () =>
		withAudit({ rows: many(3) }, async (s) => {
			s.world.harness.db.exec("BEGIN IMMEDIATE");
			try {
				expect(shown(await s.page())).toEqual([2, 1, 0]);
				expect(s.world.tap.attempts).toBe(1);
			} finally {
				s.world.harness.db.exec("ROLLBACK");
			}
		}));
});

// Test 56.
test("a failure on a later reader call fails the command, and the same request is whole again", () =>
	withAudit({ rows: many(10, (i) => (i < 6 ? moved(i, DISABLED_TENANT) : row(i))) }, async (s) => {
		s.world.tap.before = (attempt) => {
			if (attempt === 2) throw coded("ECONNRESET");
		};
		const values = { order: "asc", limit: 4 } as const;
		expect(refusalOf(await s.list(values))).toEqual(FAILED);
		expect(s.world.tap.attempts).toBe(2);
		expect(shown(await s.page(values))).toEqual([6, 7, 8, 9]);
	}));

// Test 75, the codes a real reader produces; the classifier's part is a unit test.
test("no refusal of the reader is tried again", () =>
	withAudit({ rows: [row(0), row(1, { action: "unknown" })] }, async (s) => {
		s.host.enabled = () => true;
		await s.list();
		expect(s.world.tap.attempts).toBe(1);
		s.world.tap.rows = (rows) => rows.toReversed();
		await s.list();
		expect(s.world.tap.attempts).toBe(2);
		expect(reasons(s)).toEqual(["invalid_audit_row", "reader_contract"]);
		await s.list({ tenantId: "\u{1F600}".repeat(65) });
		expect(s.world.tap.attempts).toBe(2);
	}));

// Test 75: this refusal comes before any SQL, so the calls of the real reader are counted.
test("a request that the reader refuses is not tried again", async () => {
	const world = await openSqliteWorld();
	try {
		let pauses = 0;
		const resolved = resolveOptions({
			url: "ws://127.0.0.1:1/none",
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKeys: [await generateSigningKeyPair()],
			sharing: world.sharing,
			consolePrincipal: CONSOLE,
			isTenantEnabled: () => true,
			schema,
			state: world.state,
			auditRead: { authorize: () => true },
			clock: () => new Date(T0),
			random: () => {
				pauses += 1;
				return 0;
			},
		});
		const settings = resolved.auditReadSettings as NonNullable<typeof resolved.auditReadSettings>;
		const reader = readerOf(world.sharing);
		const rejections: unknown[] = [];
		const counting = {
			resourceType: reader.resourceType,
			read: (request: Parameters<typeof reader.read>[0]) =>
				reader.read(request).catch((error: unknown) => {
					rejections.push(error);
					throw error;
				}),
		};
		const outcome = await auditList(
			{
				...resolved,
				auditReadSettings: { ...settings, readers: new Map([["project", counting]]) },
			},
			{ tenantId: "\u{1F600}".repeat(65), resourceType: "project", range: RANGE },
			T0 + 15_000,
			T0,
			performance.now(),
		);
		expect(rejections).toMatchObject([{ code: "INVALID_REQUEST" }]);
		expect(outcome).toMatchObject({
			ok: false,
			failure: { code: "INVALID_PARAMS", retryable: false, details: undefined },
		});
		expect(outcome).not.toHaveProperty("diagnostic");
		expect([world.tap.attempts, pauses]).toEqual([0, 0]);
	} finally {
		await world.close();
	}
});

describe("a host callback's rejection", () => {
	/** Each place the host is asked, by callback, tenant and how often it was asked before. */
	const PLACES = [
		["the request tenant's gate", "enabled", TENANT, 1],
		["the request's authorization", "authorize", TENANT, 1],
		["another tenant's gate", "enabled", OTHER_TENANT, 1],
		["another tenant's authorization", "authorize", OTHER_TENANT, 1],
		["the gate at release", "enabled", TENANT, 2],
		["the authorization at release", "authorize", TENANT, 2],
		["another tenant's gate at release", "enabled", OTHER_TENANT, 2],
		["another tenant's authorization at release", "authorize", OTHER_TENANT, 2],
	] as const;
	const failAt = (
		s: AuditScenario,
		[, fn, tenant, nth]: readonly [string, "enabled" | "authorize", string, number],
		fail: () => unknown,
	) => {
		let asked = 0;
		s.host.enabled = (candidate) =>
			fn === "enabled" && candidate === tenant && ++asked === nth ? fail() : true;
		s.host.authorize = (request) =>
			fn === "authorize" && request.tenantId === tenant && ++asked === nth ? fail() : true;
	};
	const mended = (s: AuditScenario) => () => {
		s.host.enabled = () => true;
		s.host.authorize = () => true;
	};

	// Test 72.
	test.each(PLACES)("may be anything at %s", (name, fn, tenant, nth) =>
		withAudit({ rows: [row(0), moved(1, OTHER_TENANT)] }, async (s) => {
			const seen = await unhandled(async () => {
				const throws = () => {
					throw everyTrap();
				};
				for (const [kind, value] of HOSTILE) {
					failAt(s, [name, fn, tenant, nth], () => Promise.reject(value()));
					const id = await s.send();
					expect([kind, refusalOf(await s.result(id))]).toEqual([kind, FAILED]);
					await recovers(s, id, mended(s));
				}
				failAt(s, [name, fn, tenant, nth], throws);
				const id = await s.send();
				expect(refusalOf(await s.result(id))).toEqual(FAILED);
				await recovers(s, id, mended(s));
				expect(reasons(s)).toEqual([]);
			});
			expect(seen).toEqual([]);
		}),
	);

	// Test 20.
	test.each(PLACES)("is an ordinary failure or a lost race at %s", (name, fn, tenant, nth) =>
		withAudit(
			{ rows: [moved(1, OTHER_TENANT)], overrides: { commandTimeoutMs: 100 } },
			async (s) => {
				failAt(s, [name, fn, tenant, nth], () => Promise.reject(new Error("host")));
				expect(refusalOf(await s.list())).toEqual(FAILED);
				failAt(s, [name, fn, tenant, nth], () => Promise.reject(coded("40001")));
				expect(refusalOf(await s.list())).toEqual(BUSY);
				failAt(s, [name, fn, tenant, nth], () => new Promise(() => undefined));
				expect(refusalOf(await s.list())).toEqual(BUSY);
				mended(s)();
				expect((await s.page()).events).toHaveLength(1);
			},
		),
	);
});

// Test 100; the cursors themselves are in audit-read.test.ts.
test("a cursor that is refused is the request's fault, not a failure", () =>
	withAudit({ rows: many(3) }, async (s) => {
		const cursor = (await s.page({ limit: 1 })).nextCursor as string;
		const answers: ResultFrame[] = [
			await s.list({ cursor: altered(cursor, -4) }),
			await s.list({ cursor, order: "asc" }),
			await s.list({ cursor: "never a cursor" }),
		];
		for (const answer of answers) expect(refusalOf(answer)).toEqual(CURSOR);
		expect(reasons(s)).toEqual([]);
		expect(s.world.tap.attempts).toBe(1);
		expect(s.clock.ms).toBe(T0);
	}));
