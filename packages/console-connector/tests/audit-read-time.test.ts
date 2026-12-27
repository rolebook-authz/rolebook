/**
 * The time one `audit.list` may take: by the connector's clock, moved inside callbacks without
 * waiting, and by elapsed time, where the tests really wait.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { DEDUP_WINDOW_MS } from "@rolebook/console-protocol";
import { unsupportedAuditStore } from "@rolebook/sharing/internal/transaction-runtime";
import { CallTimedOut } from "../src/bound.js";
import type { ConsoleConnectorEvent } from "../src/index.js";
import {
	type AuditScenario,
	BUSY,
	CLOCK_SKEW,
	clockFrom,
	FAILED,
	many,
	moved,
	NOT_AUTHORIZED,
	OTHER_TENANT,
	type Page,
	RANGE,
	reference,
	refusalOf,
	row,
	shown,
	T0,
	TENANT,
	TENANT_NOT_ENABLED,
	timers,
	unhandled,
	withAudit,
} from "./audit-read-fixture.js";
import { DISABLED_TENANT } from "./fixture.js";

const B = OTHER_TENANT;
const C = "ws_fabrikam";
const tenantOf = (index: number) => `ws_t${index}`;
const lostRace = () => Object.assign(new Error("driver"), { code: "SQLITE_BUSY" });
const never = () => new Promise<never>(() => undefined);
const block = (ms: number) => {
	const end = performance.now() + ms;
	while (performance.now() < end);
};
const lasting = async <T>(ms: number, value: T): Promise<T> => {
	await Bun.sleep(ms);
	return value;
};
/** How long `work` took, and what it answered. */
const timed = async <T>(work: () => Promise<T>) => {
	const start = performance.now();
	const value = await work();
	return { value, ms: performance.now() - start };
};
const asked = (s: AuditScenario, fn: "enabled" | "authorize", tenant: string) =>
	s.calls.filter((call) => call.fn === fn && call.tenant === tenant).length;
const outcomes = (s: AuditScenario) =>
	s.events("command").map(({ outcome, code }) => (code ? `${outcome} ${code}` : outcome));
/** `authorize` moves the clock by what `cost` says for a tenant and how often it was asked before. */
const costing = (s: AuditScenario, cost: (tenant: string, before: number) => number) => {
	const before = new Map<string, number>();
	s.host.enabled = () => true;
	s.host.authorize = ({ tenantId }) => {
		const count = before.get(tenantId) ?? 0;
		before.set(tenantId, count + 1);
		s.clock.ms += cost(tenantId, count);
		return true;
	};
};
const asc = { order: "asc" } as const;
const next = (page: Page) => ({ ...asc, cursor: page.nextCursor as string });
const lookbackLimit = { auditRead: { maxLookbackMs: T0 - Date.parse(RANGE.from) } };
const LOOKBACK = { code: "INVALID_PARAMS", details: { code: "LOOKBACK" } };

describe("a reader call that runs late, by the clock", () => {
	const withheld = { rows: many(12, (i) => moved(i, DISABLED_TENANT)) };
	const advancing = (s: AuditScenario, call: number, ms: number) => {
		s.world.tap.before = (attempt) => {
			if (attempt === call) s.clock.ms += ms;
		};
	};
	const values = { ...asc, limit: 2 };

	// Test 45.
	test("past the share on a later call: its rows are not used", () =>
		withAudit(withheld, async (s) => {
			advancing(s, 2, 5_001);
			const page = await s.page(values);
			expect(page).toMatchObject({ events: [], exhausted: false });
			expect(s.world.tap.attempts).toBe(2);
			s.host.enabled = () => true;
			expect(shown(await s.page({ ...next(page), limit: 2 }))).toEqual([2, 3]);
		}));

	test("past the share on the first call: its rows are used, and no other call is made", () =>
		withAudit(withheld, async (s) => {
			advancing(s, 1, 5_001);
			const page = await s.page(values);
			expect(page).toMatchObject({ events: [], exhausted: false });
			expect(s.world.tap.attempts).toBe(1);
			s.host.enabled = () => true;
			expect(shown(await s.page({ ...next(page), limit: 2 }))).toEqual([2, 3]);
		}));

	// Tests 45, 88 and 97: inside the share, but as slow a call again would end past it.
	test("is not followed by one that it says would end past the share", () =>
		withAudit(withheld, async (s) => {
			advancing(s, 1, 3_000);
			const page = await s.page(values);
			expect(page).toMatchObject({ events: [], exhausted: false });
			expect(s.world.tap.attempts).toBe(1);
			s.host.enabled = () => true;
			expect(shown(await s.page({ ...next(page), limit: 2 }))).toEqual([2, 3]);
		}));

	test.each([1, 2])("past the window on call %i: no page", (call) =>
		withAudit(withheld, async (s) => {
			advancing(s, call, 15_001);
			expect(refusalOf(await s.list(values))).toEqual(BUSY);
			expect(s.world.tap.attempts).toBe(call);
		}),
	);
});

describe("a lost race near a bound", () => {
	/** Runs the command; `random` runs when the pause is chosen. */
	const race = (
		body: (s: AuditScenario, random: { run: () => void }) => Promise<void>,
		auditRead: { readonly maxLookbackMs?: number } = {},
	) => {
		const random: { run: () => void } = { run: () => undefined };
		const options = {
			rows: many(12, (i) => moved(i, DISABLED_TENANT)),
			auditRead,
			overrides: {
				random: () => {
					random.run();
					return 0;
				},
			},
		};
		return withAudit(options, (s) => body(s, random));
	};
	const pauses = async (body: () => Promise<void>) => {
		let count = 0;
		await timers(async (records) => {
			await body();
			count = records.filter((record) => record.ms >= 13 && record.ms <= 100).length;
		});
		return count;
	};
	const values = { ...asc, limit: 2 };
	/** Moves the clock once the pause has begun. */
	const during = (s: AuditScenario, ms: number) => () => {
		setTimeout(() => {
			s.clock.ms += ms;
		}, 1);
	};

	// Test 76.
	test("is not tried again after the window", () =>
		race(async (s) => {
			s.world.tap.before = () => {
				s.clock.ms += 15_001;
				throw lostRace();
			};
			const taken = await pauses(async () => {
				expect(refusalOf(await s.list(values))).toEqual(BUSY);
			});
			expect([taken, s.world.tap.attempts]).toEqual([0, 1]);
		}));

	test("is not tried again when the window ends during the pause", () =>
		race(async (s, random) => {
			s.world.tap.before = (attempt) => {
				if (attempt === 2) random.run = during(s, 15_001);
				throw lostRace();
			};
			expect(refusalOf(await s.list(values))).toEqual(BUSY);
			expect(s.world.tap.attempts).toBe(2);
		}));

	test("on a later call ends the page when the pause would outlast the share", () =>
		race(async (s) => {
			s.world.tap.before = (attempt) => {
				if (attempt !== 2) return;
				s.clock.ms += 4_990;
				throw lostRace();
			};
			let page: Page | undefined;
			const taken = await pauses(async () => {
				page = await s.page(values);
			});
			expect([taken, s.world.tap.attempts]).toEqual([0, 2]);
			s.world.tap.before = () => undefined;
			s.host.enabled = () => true;
			expect(shown(await s.page({ ...next(page as Page), limit: 2 }))).toEqual([2, 3]);
		}));

	test("on a later call ends the page when the share ends during the pause", () =>
		race(async (s, random) => {
			random.run = during(s, 5_001);
			s.world.tap.before = (attempt) => {
				if (attempt === 2) throw lostRace();
			};
			expect(await s.page(values)).toMatchObject({ events: [], exhausted: false });
			expect(s.world.tap.attempts).toBe(2);
		}));

	// Test 97, the pause is checked after `random`.
	test("counts the time random takes", () =>
		race(async (s, random) => {
			random.run = () => {
				s.clock.ms += 80;
			};
			s.world.tap.before = (attempt) => {
				if (attempt !== 2) return;
				s.clock.ms += 4_970;
				throw lostRace();
			};
			const taken = await pauses(async () => {
				expect(await s.page(values)).toMatchObject({ events: [], exhausted: false });
			});
			expect([taken, s.world.tap.attempts]).toEqual([0, 2]);
		}));

	// Test 97, a third lost race on a later call is a failure.
	test("three times on a later call fails the command", () =>
		race(async (s) => {
			s.world.tap.before = (attempt) => {
				if (attempt > 1) throw lostRace();
			};
			expect(refusalOf(await s.list(values))).toEqual(BUSY);
			expect(s.world.tap.attempts).toBe(4);
		}));

	// Test 89.
	test("is not tried again when the floor passes the range during the pause", () =>
		race(async (s, random) => {
			random.run = during(s, 1);
			s.world.tap.before = () => {
				throw lostRace();
			};
			expect(refusalOf(await s.list(values))).toMatchObject(LOOKBACK);
			expect(s.world.tap.attempts).toBe(1);
		}, lookbackLimit.auditRead));
});

// Test 87.
describe("the clock at every sample", () => {
	const rows = { rows: [row(0), moved(1, OTHER_TENANT)] };
	/** How often one command that answers a page samples the clock. */
	const samplesOf = async (s: AuditScenario) => {
		const clock = clockFrom(s);
		expect((await s.list()).ok).toBe(true);
		await s.settle(5);
		clock.restore();
		return clock.samples;
	};
	const broken = {
		"is invalid from then on": [() => new Date(Number.NaN), Number.POSITIVE_INFINITY],
		"throws once": [
			() => {
				throw new Error("clock");
			},
			0,
		],
	} as const;

	test.each(Object.entries(broken))(
		"a clock that %s never lets a page out",
		(_name, [read, more]) =>
			withAudit(rows, async (s) => {
				const total = await samplesOf(s);
				// Two at admission, one after the gate, two around every other call, and the last one.
				expect(total).toBeGreaterThan(12);
				const seen = await unhandled(async () => {
					for (let from = 3; from <= total; from++) {
						s.clock.ms += 2_000;
						s.log.length = 0;
						const clock = clockFrom(s, from, read, from + more);
						const id = await s.send();
						expect([from, refusalOf(await s.result(id))]).toEqual([from, CLOCK_SKEW]);
						await s.settle(2);
						clock.restore();
						expect(outcomes(s)).toEqual(["failed CLOCK_SKEW"]);
						expect(s.results(id)).toHaveLength(1);
						expect((await s.resend(id)).ok).toBe(true);
					}
				});
				expect(seen).toEqual([]);
				expect(s.events("audit_read")).toEqual([]);
			}),
	);

	test("does not matter for a tenant that is not enabled", () =>
		withAudit(rows, async (s) => {
			const clock = clockFrom(s, 3);
			expect(refusalOf(await s.list({ tenantId: DISABLED_TENANT }))).toEqual(TENANT_NOT_ENABLED);
			clock.restore();
		}));

	// Test 89, the floor at the delivery boundary.
	test.each([
		["window", 15_001, BUSY],
		["lookback floor", 1, LOOKBACK],
	] as const)("the last one may be past the %s", (_name, ms, expected) =>
		withAudit({ ...rows, ...lookbackLimit }, async (s) => {
			const total = await samplesOf(s);
			const clock = clockFrom(s, total, () => new Date(s.clock.ms + ms));
			expect(refusalOf(await s.list())).toMatchObject(expected);
			await s.settle(2);
			expect(clock.samples).toBe(total);
			expect(outcomes(s)).toEqual(["answered", `failed ${expected.code}`]);
		}),
	);

	test("is not touched by a listener before the page is out", () =>
		withAudit(rows, async (s) => {
			let change: () => void = () => undefined;
			s.connector.events.on("command", () => change());
			for (const spoil of [
				() => {
					s.clock.ms += 15_001;
				},
				() => {
					s.clock.read = () => new Date(Number.NaN);
				},
			]) {
				change = spoil;
				expect((await s.list()).ok).toBe(true);
			}
		}));

	test("set back, does not start the share again", () =>
		withAudit({ rows: [moved(0, B), moved(1, C)] }, async (s) => {
			s.world.tap.before = () => {
				s.clock.ms += 5_500;
			};
			costing(s, (tenant) => (tenant === B ? -5_500 : 0));
			expect(shown(await s.page(asc))).toEqual([0]);
			expect(asked(s, "enabled", C)).toBe(0);
		}));
});

// Test 88.
describe("the collecting share, by the clock", () => {
	test("leaves time to release, so a walk always moves on", () =>
		withAudit({ rows: many(100, (i) => moved(i, tenantOf(i))) }, async (s) => {
			costing(s, () => 1_000);
			const pages = await s.walk(asc);
			expect(pages.map((page) => page.events.length)).toEqual(Array.from({ length: 25 }, () => 4));
			expect(pages.flatMap((page) => page.events)).toEqual(
				(await reference(s.world, "asc")) as Page["events"],
			);
			expect(s.results().every((frame) => frame.ok)).toBe(true);
			// The entry, four decisions, and the same five at release.
			expect(s.calls.slice(0, 20).filter((call) => call.fn === "authorize")).toHaveLength(10);
		}));

	test("does not start what the slowest call so far would not finish", () =>
		withAudit({ rows: [moved(0, B), moved(1, C)] }, async (s) => {
			costing(s, (tenant) => (tenant === B ? 4_000 : 0));
			const page = await s.page(asc);
			expect(shown(page)).toEqual([0]);
			expect(asked(s, "authorize", C)).toBe(0);
			expect(shown(await s.page(next(page)))).toEqual([1]);
		}));

	test("does not use an answer that came too late", () =>
		withAudit({ rows: [moved(0, B), moved(1, C)] }, async (s) => {
			costing(s, (tenant) => (tenant === B ? 1_000 : tenant === C ? 9_000 : 0));
			const page = await s.page(asc);
			expect(shown(page)).toEqual([0]);
			expect(asked(s, "authorize", C)).toBe(1);
			expect(refusalOf(await s.list(next(page)))).toEqual(BUSY);
		}));

	test("does not bound the first row, nor later rows that add nothing to release", () =>
		withAudit({ rows: [moved(0, B), row(1), moved(2, B), moved(3, C)] }, async (s) => {
			costing(s, (tenant) => (tenant === TENANT ? 6_000 : tenant === B ? 1_000 : 0));
			const start = s.clock.ms;
			const page = await s.page(asc);
			expect(s.clock.ms - start).toBe(14_000);
			expect(shown(page)).toEqual([0, 1, 2]);
			expect(asked(s, "enabled", C)).toBe(0);
			expect(shown(await s.page(next(page)))).toEqual([3]);
		}));

	test("cannot help a host whose checks alone fill the window", () =>
		withAudit({ rows: many(3, (i) => moved(i, tenantOf(i))) }, async (s) => {
			costing(s, () => 4_000);
			for (let i = 0; i < 2; i++) {
				expect(refusalOf(await s.list(asc))).toEqual(BUSY);
				s.clock.ms += 1_000;
			}
			costing(s, () => 3_000);
			expect(shown(await s.page(asc))).toEqual([0]);
		}));

	test("cannot help a host that is much slower at release", () =>
		withAudit({ rows: many(100, (i) => moved(i, tenantOf(i))) }, async (s) => {
			const slow = () =>
				costing(s, (tenant, before) => (tenant === TENANT ? 0 : before === 0 ? 1_000 : 3_000));
			for (let i = 0; i < 2; i++) {
				slow();
				s.calls.length = 0;
				expect(refusalOf(await s.list(asc))).toEqual(BUSY);
				// Five rows, four of them approved again.
				expect(s.calls.filter((call) => call.fn === "authorize")).toHaveLength(2 + 5 + 4);
			}
			slow();
			const start = s.clock.ms;
			expect(shown(await s.page({ ...asc, limit: 1 }))).toEqual([0]);
			expect(s.clock.ms - start).toBe(4_000);
		}));

	test("is not reached by a request that is too slow at entry", () =>
		withAudit({ rows: many(3) }, async (s) => {
			costing(s, () => 15_001);
			expect(refusalOf(await s.list(asc))).toEqual(BUSY);
			expect(s.world.tap.attempts).toBe(0);
			costing(s, () => 0);
			expect((await s.list(asc)).ok).toBe(true);
		}));

	// Test 103.
	test("keeps no later row whose remembered approval would add to release", () =>
		withAudit({ rows: [row(0, { fromTenantId: B, toTenantId: C }), moved(1, B)] }, async (s) => {
			s.host.enabled = (tenant) => {
				s.clock.ms += 1_750;
				return tenant !== C;
			};
			s.host.authorize = () => {
				s.clock.ms += 1_750;
				return true;
			};
			const start = s.clock.ms;
			const first = await s.page(asc);
			expect(first).toMatchObject({ events: [], exhausted: false });
			expect(s.clock.ms - start).toBe(12_250);
			expect(asked(s, "enabled", B)).toBe(1);
			const second = await s.page(next(first));
			expect(shown(second)).toEqual([1]);
			expect(second.exhausted).toBe(true);
			expect(s.clock.ms - start).toBe(12_250 + 14_000);
		}));
});

describe("answers that arrive late, by the clock", () => {
	const rows = { rows: [row(0), moved(1, B)] };
	/** The `nth` call of `fn` about `tenant` runs `late`; everything else is allowed. */
	const at = (
		s: AuditScenario,
		fn: "enabled" | "authorize",
		tenant: string,
		nth: number,
		late: () => unknown,
	) => {
		let count = 0;
		const answer = (name: string, candidate: string) =>
			name === fn && candidate === tenant && ++count === nth ? late() : true;
		s.host.enabled = (candidate) => answer("enabled", candidate);
		s.host.authorize = (request) => answer("authorize", request.tenantId);
	};

	// Test 98.
	test.each([
		["authorize", TENANT, 1, BUSY],
		["enabled", TENANT, 2, BUSY],
		["authorize", TENANT, 2, BUSY],
		["authorize", B, 1, BUSY],
		["authorize", B, 2, BUSY],
		["enabled", TENANT, 1, TENANT_NOT_ENABLED],
	] as const)("a late refusal by %s for %s, call %i", (fn, tenant, nth, expected) =>
		withAudit(rows, async (s) => {
			at(s, fn, tenant, nth, () => {
				s.clock.ms += 15_001;
				return false;
			});
			expect(refusalOf(await s.list())).toEqual(expected);
		}),
	);
	test("a refusal in time is the refusal", () =>
		withAudit(rows, async (s) => {
			at(s, "authorize", TENANT, 1, () => {
				s.clock.ms += 14_999;
				return false;
			});
			expect(refusalOf(await s.list())).toEqual(NOT_AUTHORIZED);
		}));

	// Test 99.
	const invalid = (s: AuditScenario) => {
		s.clock.read = () => new Date(Number.NaN);
	};
	const fails = () => {
		throw new Error("host");
	};
	test.each([
		["the window before the lookback", 15_001, false, false, BUSY],
		["the clock before both", 15_001, true, false, CLOCK_SKEW],
		["the window before a failure", 15_001, false, true, BUSY],
		["the lookback before a failure", 1, false, true, LOOKBACK],
		["a failure alone", 0, false, true, FAILED],
	] as const)("the order is %s", async (_name, ms, broken, throws, expected) => {
		for (const [fn, tenant, nth] of [
			["enabled", B, 1],
			["authorize", B, 1],
			["enabled", TENANT, 2],
			["authorize", B, 2],
		] as const)
			await withAudit({ ...rows, ...lookbackLimit }, async (s) => {
				at(s, fn, tenant, nth, () => {
					s.clock.ms += ms;
					if (broken) invalid(s);
					return throws ? fails() : true;
				});
				expect(refusalOf(await s.list())).toMatchObject(expected);
				expect(s.events("audit_read")).toEqual([]);
			});
	});

	// Test 89.
	test("the floor passes the range before a second reader call", () =>
		withAudit({ rows: many(4, (i) => moved(i, DISABLED_TENANT)), ...lookbackLimit }, async (s) => {
			s.world.tap.before = () => {
				s.clock.ms += 1;
			};
			expect(refusalOf(await s.list({ limit: 1 }))).toMatchObject(LOOKBACK);
			expect(s.world.tap.attempts).toBe(1);
		}));

	test("the floor passes the range right before a second reader call", () =>
		withAudit({ rows: many(4, (i) => moved(i, DISABLED_TENANT)), ...lookbackLimit }, async (s) => {
			let clock: ReturnType<typeof clockFrom> | undefined;
			s.host.enabled = (tenant) => {
				// The first sample from here is the one after this answer, the second the reader's.
				if (tenant === DISABLED_TENANT) clock = clockFrom(s, 2, () => new Date(s.clock.ms + 1));
				return tenant === TENANT;
			};
			expect(refusalOf(await s.list({ limit: 1 }))).toMatchObject(LOOKBACK);
			clock?.restore();
			expect(asked(s, "enabled", DISABLED_TENANT)).toBe(1);
			expect(s.world.tap.attempts).toBe(1);
		}));
});

// Test 95.
describe("the window in real time", () => {
	test("bounds the tenant gate", () =>
		withAudit({ rows: many(2) }, async (s) => {
			s.host.enabled = never;
			const late = await timed(() => s.list({}, { windowMs: 300 }));
			expect(refusalOf(late.value)).toEqual(BUSY);
			expect(late.ms).toBeWithin(250, 900);
			s.host.enabled = () => lasting(100, false);
			expect(refusalOf(await s.list({}, { windowMs: 600 }))).toEqual(TENANT_NOT_ENABLED);
		}));

	test("runs while the gate blocks, without a fresh wait after", () =>
		withAudit({ rows: many(2) }, async (s) => {
			s.host.enabled = () => {
				block(300);
				return never();
			};
			const { value, ms } = await timed(() => s.list({}, { windowMs: 400 }));
			expect(refusalOf(value)).toEqual(BUSY);
			expect(ms).toBeWithin(350, 640);
		}));

	test("starts at admission, before the ACK", () =>
		withAudit({ rows: many(2) }, async (s) => {
			let entry = true;
			s.host.authorize = () => {
				const first = entry;
				entry = false;
				return first ? lasting(350, true) : true;
			};
			expect((await s.list({}, { windowMs: 500 })).ok).toBe(true);
			entry = true;
			s.socket.send = (frame) => {
				if (frame.type === "command.ack") block(200);
			};
			expect(refusalOf(await s.list({}, { windowMs: 500 }))).toEqual(BUSY);
		}));

	test("leaves the gate what a slow ACK left of it", () =>
		withAudit({ rows: many(2) }, async (s) => {
			s.socket.send = (frame) => {
				if (frame.type === "command.ack") block(200);
			};
			s.host.enabled = never;
			await timers(async (records) => {
				expect(refusalOf(await s.list({}, { windowMs: 500 }))).toEqual(BUSY);
				expect(records).toHaveLength(1);
				expect(records[0]?.ms).toBeWithin(1, 301);
			});
		}));

	test("needs a start that could be read", () =>
		withAudit({ rows: many(2) }, async (s) => {
			const unreadable = async (enabled: boolean) => {
				const id = await s.send({}, { id: `rcmd_${crypto.randomUUID().replaceAll("-", "")}` });
				const now = spyOn(performance, "now").mockImplementation(() => {
					throw new Error("performance");
				});
				s.host.enabled = () => {
					now.mockRestore();
					return enabled;
				};
				try {
					return { id, frame: await s.result(id) };
				} finally {
					now.mockRestore();
				}
			};
			const { id, frame } = await unreadable(true);
			expect(refusalOf(frame)).toEqual(CLOCK_SKEW);
			expect(s.results(id)).toHaveLength(1);
			expect(refusalOf((await unreadable(false)).frame)).toEqual(TENANT_NOT_ENABLED);
			expect(s.events("audit_read")).toEqual([]);
			s.host.enabled = () => true;
			// Both took a token.
			for (let i = 0; i < 8; i++) expect((await s.list()).ok).toBe(true);
			expect(refusalOf(await s.list())).toMatchObject({ details: { code: "AUDIT_RATE_LIMITED" } });
		}));

	// Test 96.
	test("is not lengthened by a clock set back", () =>
		withAudit({ rows: many(2) }, async (s) => {
			const slow = async () => {
				s.clock.ms -= 1_000;
				return lasting(150, true);
			};
			s.host.enabled = slow;
			s.host.authorize = slow;
			const { value, ms } = await timed(() => s.list({}, { windowMs: 400 }));
			expect(refusalOf(value)).toEqual(BUSY);
			expect(ms).toBeWithin(300, 700);
			expect(s.calls.length).toBeLessThanOrEqual(3);
		}));
});

// Test 97.
describe("the collecting share in real time", () => {
	/** A share of 300 ms. */
	const short = { windowMs: 900 };
	const quiet = (records: readonly { readonly state: string }[]) =>
		expect(records.filter((record) => record.state === "pending")).toEqual([]);

	test("cuts a check that hangs, and the page keeps the rows before it", () =>
		withAudit({ rows: [row(0), moved(1, B), row(2)] }, async (s) => {
			s.host.authorize = ({ tenantId }) => (tenantId === B ? never() : true);
			await timers(async (records) => {
				const { value: page, ms } = await timed(() => s.page(asc, short));
				expect(shown(page)).toEqual([0]);
				expect(page.exhausted).toBe(false);
				expect(ms).toBeWithin(250, 800);
				quiet(records);
			});
			// Released after the cut.
			expect(s.calls.slice(-3).map(({ fn, tenant }) => [fn, tenant])).toEqual([
				["authorize", B],
				["enabled", TENANT],
				["authorize", TENANT],
			]);
		}));

	test("cuts a reader call that hangs, and the cursor stays before it", () =>
		withAudit({ rows: many(6, (i) => moved(i, DISABLED_TENANT)) }, async (s) => {
			const gate = Promise.withResolvers<unknown>();
			s.world.tap.before = (attempt) => (attempt === 2 ? gate.promise : undefined);
			await timers(async (records) => {
				const page = await s.page({ ...asc, limit: 2 }, short);
				expect(page).toMatchObject({ events: [], exhausted: false });
				quiet(records);
				gate.resolve(undefined);
				s.host.enabled = () => true;
				expect(shown(await s.page({ ...next(page), limit: 2 }))).toEqual([2, 3]);
			});
		}));

	test("is not what ends a call that commandTimeoutMs ends", () =>
		withAudit({ rows: [row(0), moved(1, B)], overrides: { commandTimeoutMs: 100 } }, async (s) => {
			s.host.authorize = ({ tenantId }) => (tenantId === B ? never() : true);
			await timers(async (records) => {
				expect(refusalOf(await s.list(asc))).toEqual(BUSY);
				quiet(records);
			});
		}));

	test("is not what a rejection with a timeout says", async () => {
		await withAudit({ rows: [row(0), moved(1, B)] }, async (s) => {
			s.host.authorize = ({ tenantId }) =>
				tenantId === B ? Promise.reject(new CallTimedOut()) : true;
			expect(refusalOf(await s.list(asc))).toEqual(BUSY);
		});
		await withAudit({ rows: many(4, (i) => moved(i, DISABLED_TENANT)) }, async (s) => {
			s.world.tap.before = (attempt) => {
				if (attempt === 2) throw new CallTimedOut();
			};
			expect(refusalOf(await s.list({ ...asc, limit: 1 }))).toEqual(BUSY);
			expect(s.world.tap.attempts).toBe(2);
		});
	});

	/** How the abandoned `authorize` settles, and what the next command's own call answers. */
	const late = [
		["true, while the next one is refused", true, false],
		["false, while the next one is allowed", false, true],
		["a rejection, while the next one is allowed", new Error("late"), true],
	] as const;
	test.each(late)("does not hear a cut call that settles with %s", (_name, settled, answer) =>
		withAudit({ rows: [row(0), moved(1, B), row(2)] }, async (s) => {
			const old = Promise.withResolvers<boolean>();
			const own = Promise.withResolvers<boolean>();
			let calls = 0;
			s.host.authorize = ({ tenantId }) => {
				if (tenantId !== B) return true;
				calls += 1;
				return calls === 1 ? old.promise : calls === 2 ? own.promise : true;
			};
			const seen = await unhandled(async () => {
				const first = await s.send(asc, short);
				const frame = await s.result(first);
				if (!frame.ok) throw new Error(frame.error.code);
				const page = frame.result as Page;
				expect(shown(page)).toEqual([0]);
				const second = await s.send(next(page));
				await s.until(() => (calls === 2 ? true : undefined));
				if (settled instanceof Error) old.reject(settled);
				else old.resolve(settled);
				await s.settle(20);
				own.resolve(answer);
				const after = await s.result(second);
				if (!after.ok) throw new Error(after.error.code);
				expect(shown(after.result as Page)).toEqual(answer ? [1, 2] : [2]);
				expect(s.results(first)).toHaveLength(1);
				expect(outcomes(s)).toEqual(["answered", "answered"]);
				expect(s.events("audit_read")).toEqual([]);
			});
			expect(seen).toEqual([]);
		}),
	);
	test("does not hear a cut call that settles between two commands", () =>
		withAudit({ rows: [row(0), moved(1, B)] }, async (s) => {
			const old = Promise.withResolvers<boolean>();
			let calls = 0;
			s.host.authorize = ({ tenantId }) => (tenantId === B && ++calls === 1 ? old.promise : true);
			const page = await s.page(asc, short);
			const logged = s.log.length;
			old.resolve(true);
			await s.settle(20);
			expect(s.log).toHaveLength(logged);
			expect(shown(await s.page(next(page)))).toEqual([1]);
			expect(calls).toBe(3);
		}));

	test("runs while a check blocks, without a fresh wait after", () =>
		withAudit({ rows: [row(0), moved(1, B)] }, async (s) => {
			s.world.tap.before = () => Bun.sleep(400);
			let started = 0;
			s.host.authorize = ({ tenantId }) => {
				if (tenantId !== B) return true;
				started = performance.now();
				block(300);
				return never();
			};
			await timers(async (records) => {
				// A share of 600 ms, of which about 200 are left for the check.
				const page = await s.page(asc, { windowMs: 1_800 });
				expect(performance.now() - started).toBeWithin(299, 450);
				expect(shown(page)).toEqual([0]);
				quiet(records);
			});
		}));

	test("counts how long the gate took when it decides what to start", () =>
		withAudit({ rows: [row(0), moved(1, B)] }, async (s) => {
			let first = true;
			s.host.enabled = () => {
				const entry = first;
				first = false;
				return entry ? lasting(200, true) : true;
			};
			expect(shown(await s.page(asc, short))).toEqual([0]);
			expect(asked(s, "enabled", B)).toBe(0);
		}));
});

// Test 101.
describe("every call has one timer", () => {
	const observed = async (
		s: AuditScenario,
		run: (marks: readonly number[]) => Promise<void>,
		answer: (call: number) => unknown = () => true,
	) => {
		await timers(async (records) => {
			/** The timers there were when each call of foreign code began. */
			const marks: number[] = [];
			const mark = () => {
				// Those of earlier calls are over.
				expect(records.slice(0, -1).filter((record) => record.state === "pending")).toEqual([]);
				expect(records.at(-1)?.state).toBe("pending");
				marks.push(records.length);
				return marks.length;
			};
			s.host.enabled = () => answer(mark());
			s.host.authorize = () => answer(mark());
			s.world.tap.before = () => {
				mark();
			};
			await run(marks);
			expect(marks).toEqual(marks.map((_, index) => index + 1));
			expect(records).toHaveLength(marks.length);
			expect(records.filter((record) => record.state === "pending")).toEqual([]);
			for (const record of records) expect(record.ms).toBeLessThanOrEqual(15_000);
		});
	};

	test("armed before the call and cleared after it", () =>
		withAudit({ rows: [row(0), moved(1, B)] }, async (s) => {
			await observed(s, async (marks) => {
				expect((await s.list()).ok).toBe(true);
				// The entry, one reader call, another tenant, and release.
				expect(marks).toHaveLength(2 + 1 + 2 + 2 + 2);
			});
		}));

	test("also when the call throws or is given up on", async () => {
		await withAudit({ rows: [moved(1, B)] }, async (s) => {
			await observed(
				s,
				async () => expect(refusalOf(await s.list())).toEqual(FAILED),
				(call) => {
					if (call === 4) throw new Error("host");
					return true;
				},
			);
		});
		await withAudit({ rows: [moved(1, B)], overrides: { commandTimeoutMs: 100 } }, async (s) => {
			await observed(
				s,
				async () => expect(refusalOf(await s.list())).toEqual(BUSY),
				(call) => (call === 4 ? never() : true),
			);
		});
	});
});

// Test 102.
describe("delivery", () => {
	/** Frames by type, events whole. */
	const sequence = (s: AuditScenario) =>
		s.log.map((entry) => (entry.kind === "frame" ? entry.frame.type : entry.event));
	const command = { type: "command", name: "audit.list" } as const;
	const answered = { ...command, outcome: "answered" } as const;
	const failed = (code: string) => ({ ...command, outcome: "failed", code }) as const;
	type Reason = Extract<ConsoleConnectorEvent, { type: "audit_read" }>["reason"];
	const diagnosed = (reason: Reason) => ({ type: "audit_read", reason }) as const;
	/** `row(0)` alone is a page; with the row after it, there is none. */
	const badRow = { rows: [row(0), row(1, { action: "unknown" })] };

	test("comes before the events, of which there is one of each at most", () =>
		withAudit(badRow, async (s) => {
			await s.page({ ...asc, limit: 1 });
			await s.settle(5);
			expect(sequence(s)).toEqual(["command.ack", "command.result", answered]);
			for (const [spoil, code, reason] of [
				[() => undefined, "INTERNAL", "invalid_audit_row"],
				[
					() => {
						s.world.tap.rows = (rows) => rows.toReversed();
					},
					"INTERNAL",
					"reader_contract",
				],
				[
					() => {
						s.world.tap.before = () => {
							throw unsupportedAuditStore(new Error("encoding"));
						};
					},
					"UNSUPPORTED_COMMAND",
					"unsupported_database",
				],
				[
					() => {
						s.world.tap.before = () => {
							throw new Error("driver");
						};
					},
					"INTERNAL",
					"read_failed",
				],
			] as const) {
				spoil();
				s.log.length = 0;
				expect(refusalOf(await s.list())).toMatchObject({ code });
				await s.settle(5);
				expect(sequence(s)).toEqual([
					"command.ack",
					"command.result",
					failed(code),
					diagnosed(reason),
				]);
			}
		}));

	test("of other commands still follows their event", () =>
		withAudit(
			{
				overrides: {
					directory: { listResources: async () => ({ items: [], nextCursor: null }) } as never,
				},
			},
			async (s) => {
				await s.cloud.signAndSend(
					"directory.listResources",
					{ tenantId: TENANT, type: "project", limit: 10 },
					{
						issuedAt: new Date(T0).toISOString(),
						expiresAt: new Date(T0 + 15_000).toISOString(),
					},
				);
				await s.until(() => s.results().at(0));
				expect(sequence(s)).toEqual([
					"command.ack",
					{ type: "command", name: "directory.listResources", outcome: "answered" },
					"command.result",
				]);
			},
		));

	const failures = [
		["send throws", "throw"],
		["the socket is closed", "close"],
	] as const;
	test.each(failures)("that fails because %s still reports the outcome, once", (_name, how) =>
		withAudit(badRow, async (s) => {
			const seen = await unhandled(async () => {
				for (const [values, events] of [
					[{ ...asc, limit: 1 }, [answered]],
					[{}, [failed("INTERNAL"), diagnosed("invalid_audit_row")]],
				] as const) {
					s.log.length = 0;
					if (how === "throw")
						s.socket.send = (frame) => {
							if (frame.type === "command.result") throw new Error("socket");
						};
					else
						s.world.tap.before = () => {
							s.socket.closed = true;
						};
					const id = await s.send(values);
					await s.until(() => s.events("command").at(0));
					await s.settle(10);
					expect(sequence(s)).toEqual(["command.ack", ...events]);
					s.socket.send = () => undefined;
					s.socket.closed = false;
					s.world.tap.before = () => undefined;
					// It runs again.
					expect((await s.resend(id)).ok).toBe(events.length === 1);
				}
				// Two commands and their two repeats took a token each, delivered or not.
				for (let i = 0; i < 6; i++) expect((await s.list({ ...asc, limit: 1 })).ok).toBe(true);
				expect(refusalOf(await s.list())).toMatchObject({
					details: { code: "AUDIT_RATE_LIMITED" },
				});
			});
			expect(seen).toEqual([]);
		}),
	);

	test.each(["throw", "closing"] as const)("of the ACK that fails (%s) runs nothing", (how) =>
		withAudit({ rows: many(2) }, async (s) => {
			const seen = await unhandled(async () => {
				let readyReads = 0;
				if (how === "throw")
					s.socket.send = (frame) => {
						if (frame.type === "command.ack") throw new Error("socket");
					};
				else s.socket.readyState = (actual) => (++readyReads >= 4 ? WebSocket.CLOSING : actual);
				const id = await s.send();
				await s.settle(50);
				if (how === "closing") expect(readyReads).toBe(4);
				expect([s.log, s.calls, s.world.tap.attempts]).toEqual([[], [], 0]);
				s.socket.send = () => undefined;
				s.socket.readyState = undefined;
				expect((await s.resend(id)).ok).toBe(true);
				for (let i = 0; i < 8; i++) expect((await s.list()).ok).toBe(true);
				expect(refusalOf(await s.list())).toMatchObject({
					details: { code: "AUDIT_RATE_LIMITED" },
				});
			});
			expect(seen).toEqual([]);
		}),
	);

	const signedAt = (ms: number, windowMs: number) => ({
		issuedAt: new Date(ms).toISOString(),
		expiresAt: new Date(ms + windowMs).toISOString(),
	});
	const page = { tenantId: TENANT, type: "project", limit: 10 };
	/** The next `command.ack` throws; every later frame goes out. */
	const throwNextAck = (s: AuditScenario) => {
		const state = { thrown: 0 };
		s.socket.send = (frame) => {
			if (frame.type !== "command.ack" || state.thrown > 0) return;
			state.thrown += 1;
			throw new Error("socket");
		};
		return state;
	};
	/** Counts the calls of an ordinary read and of an ordered change. */
	const counting = () => {
		const handled: string[] = [];
		const overrides = {
			directory: {
				listResources: async () => {
					handled.push("directory.listResources");
					return { items: [], nextCursor: null };
				},
			},
			sharing: {
				forTenant: () => ({
					execute: async () => {
						handled.push("sharing.execute");
						return { ok: true, code: "APPLIED", sharingRevision: "r1" };
					},
				}),
			},
		} as never;
		return { handled, options: { auditRead: null, overrides } };
	};

	test.each(["directory.listResources", "sharing.execute"] as const)(
		"of %s that throws runs nothing, and a redelivery runs it once",
		(name) => {
			const { handled, options } = counting();
			return withAudit(options, async (s) => {
				const seen = await unhandled(async () => {
					const ack = throwNextAck(s);
					const { id } =
						name === "sharing.execute"
							? await s.cloud.signAndSend(
									name,
									{
										tenantId: TENANT,
										change: {
											kind: "grantRole",
											resource: { type: "project", id: "prj_1" },
											subject: { type: "user", id: "usr_dana" },
											role: "viewer",
										},
									},
									signedAt(T0, 60_000),
								)
							: await s.cloud.signAndSend(name, page, signedAt(T0, 15_000));
					await s.until(() => (ack.thrown === 1 ? true : undefined));
					await s.settle();
					expect([handled, s.log]).toEqual([[], []]);
					expect((await s.resend(id)).ok).toBe(true);
					expect(handled).toEqual([name]);
					expect(s.connector.maxConcurrentMutations).toBe(name === "sharing.execute" ? 1 : 0);
				});
				expect(seen).toEqual([]);
			});
		},
	);

	test("of a repeated read that throws keeps what was remembered of the first delivery", () => {
		const { handled, options } = counting();
		return withAudit(options, async (s) => {
			const { id } = await s.cloud.signAndSend(
				"directory.listResources",
				page,
				signedAt(T0, 15_000),
			);
			expect((await s.result(id)).ok).toBe(true);
			const ack = throwNextAck(s);
			s.cloud.resend(id);
			await s.until(() => (ack.thrown === 1 ? true : undefined));
			await s.settle();
			expect(handled).toHaveLength(1);
			// The same bytes run again; other bytes under the ID are still a mismatch.
			expect((await s.resend(id)).ok).toBe(true);
			expect(handled).toHaveLength(2);
			// Signing again replaces what `resend` sends, so the first bytes are signed anew below.
			const change = async (at: number) => {
				const before = s.results(id).length;
				await s.cloud.signAndSend(
					"directory.listResources",
					{ ...page, limit: 11 },
					{ id, ...signedAt(at, 15_000) },
				);
				return s.result(id, before + 1);
			};
			expect(refusalOf(await change(T0))).toMatchObject({ code: "DUPLICATE_MISMATCH" });
			// After another throw the entry still expires with its last completion.
			const again = throwNextAck(s);
			await s.cloud.signAndSend("directory.listResources", page, { id, ...signedAt(T0, 15_000) });
			await s.until(() => (again.thrown === 1 ? true : undefined));
			await s.settle();
			expect(refusalOf(await change(T0))).toMatchObject({ code: "DUPLICATE_MISMATCH" });
			s.clock.ms = T0 + DEDUP_WINDOW_MS + 1;
			expect((await change(s.clock.ms)).ok).toBe(true);
			expect(handled).toHaveLength(3);
		});
	});

	test.each(["throw", "closing"] as const)(
		"of a repeated audit read that fails (%s) keeps what was remembered of the first delivery",
		(how) =>
			withAudit({ rows: many(2) }, async (s) => {
				const id = await s.send();
				expect((await s.result(id)).ok).toBe(true);
				const attempts = s.world.tap.attempts;
				let reached = 0;
				if (how === "throw")
					s.socket.send = (frame) => {
						if (frame.type !== "command.ack") return;
						reached = 4;
						throw new Error("socket");
					};
				else s.socket.readyState = (actual) => (++reached >= 4 ? WebSocket.CLOSING : actual);
				s.cloud.resend(id);
				await s.until(() => (reached >= 4 ? true : undefined));
				await s.settle();
				s.socket.send = () => undefined;
				s.socket.readyState = undefined;
				expect(s.world.tap.attempts).toBe(attempts);
				expect(refusalOf(await s.list({ limit: 1 }, { id }))).toMatchObject({
					code: "DUPLICATE_MISMATCH",
				});
				// The first bytes, signed again, still run.
				expect((await s.list({}, { id })).ok).toBe(true);
			}),
	);
});

describe("when the clock interrupts an audit read", () => {
	test.each(["stop", "restart"] as const)(
		"at admission (%s), nothing runs and no rate token is spent",
		(how) =>
			withAudit({ rows: many(2) }, async (s) => {
				const seen = await unhandled(async () => {
					s.socket.readyState = () => WebSocket.OPEN;
					let stopping: Promise<void> | undefined;
					let restarted: Promise<void> | undefined;
					const clock = clockFrom(
						s,
						2,
						() => {
							stopping = s.connector.stop();
							if (how === "restart") restarted = s.connector.start();
							return new Date(Number.NaN);
						},
						2,
					);
					await s.send();
					await s.until(() => (stopping !== undefined ? true : undefined));
					await stopping;
					await s.settle(50);
					if (how === "stop") expect(clock.samples).toBe(2);
					expect(s.frames().filter((frame) => frame.type !== "hello")).toEqual([]);
					expect([s.events("command"), s.calls, s.world.tap.attempts]).toEqual([[], [], 0]);
					clock.restore();
					s.socket.readyState = undefined;
					if (how === "restart") {
						await restarted;
						await s.until(() => s.events("connected").at(0));
						s.log.length = 0;
						for (let i = 0; i < 10; i++) expect((await s.list()).ok).toBe(true);
						expect(refusalOf(await s.list())).toMatchObject({
							details: { code: "AUDIT_RATE_LIMITED" },
						});
					}
				});
				expect(seen).toEqual([]);
			}),
	);

	test.each(["stop", "restart"] as const)(
		"at final delivery (%s), no result is sent on a stale open socket",
		(how) =>
			withAudit({ rows: many(2) }, async (s) => {
				const seen = await unhandled(async () => {
					let authorizeCalls = 0;
					let stopping: Promise<void> | undefined;
					let restarted: Promise<void> | undefined;
					let armed: ReturnType<typeof clockFrom> | undefined;
					s.socket.readyState = () => WebSocket.OPEN;
					s.host.authorize = () => {
						authorizeCalls += 1;
						if (authorizeCalls === 2) {
							armed = clockFrom(
								s,
								2,
								() => {
									stopping = s.connector.stop();
									if (how === "restart") restarted = s.connector.start();
									return new Date(s.clock.ms);
								},
								2,
							);
						}
						return true;
					};
					await s.send();
					await s.until(() => s.events("command").at(0));
					await stopping;
					await s.settle(50);
					expect(s.world.tap.attempts).toBe(1);
					expect(
						s
							.frames()
							.filter((frame) => frame.type !== "hello")
							.map((frame) => frame.type),
					).toEqual(["command.ack"]);
					expect(s.events("command")).toMatchObject([{ outcome: "answered" }]);
					armed?.restore();
					s.socket.readyState = undefined;
					if (how === "restart") {
						await restarted;
						await s.until(() => s.events("connected").at(0));
					}
				});
				expect(seen).toEqual([]);
			}),
	);
});
