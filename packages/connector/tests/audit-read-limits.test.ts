/** How often and how many at once, how far back, and what a refused `audit.list` costs. */
import { describe, expect, test } from "bun:test";
import {
	type Command,
	type CommandParams,
	generateSigningKeyPair,
	signEnvelope,
	type SigningKeyPair,
} from "@rolebook/connector-protocol";
import {
	type AuditScenario,
	auditScenario,
	BUSY,
	CLOCK_SKEW,
	clockFrom,
	CURSOR,
	FAILED,
	many,
	NOT_AUTHORIZED,
	RANGE,
	refusalOf,
	row,
	shown,
	T0,
	TENANT,
	TENANT_NOT_ENABLED,
	withAudit,
} from "./audit-read-fixture.js";
import { DANA, ENVIRONMENT } from "./fixture.js";
import { grant } from "./support.js";

const ACTIVE = { ...BUSY, details: { code: "AUDIT_READ_ACTIVE" } };
const limited = (retryAfterMs: number) => ({
	...BUSY,
	details: { code: "AUDIT_RATE_LIMITED", retryAfterMs },
});

/** Exactly `count` more pages pass at this instant. */
async function remaining(s: AuditScenario, count: number, retryAfterMs = 1_000) {
	for (let i = 0; i < count; i++) expect((await s.list({ limit: 1 })).ok).toBe(true);
	expect(refusalOf(await s.list({ limit: 1 }))).toEqual(limited(retryAfterMs));
}

/** A directory whose reads are held until released. */
function heldDirectory() {
	let gate = Promise.withResolvers<unknown>();
	const running = { count: 0 };
	return {
		running,
		release() {
			gate.resolve(undefined);
			gate = Promise.withResolvers();
		},
		directory: {
			listResources: async () => {
				running.count += 1;
				await gate.promise;
				running.count -= 1;
				return { items: [], nextCursor: null };
			},
		} as never,
	};
}
const window = (s: AuditScenario, ms = 15_000) => ({
	issuedAt: new Date(s.clock.ms).toISOString(),
	expiresAt: new Date(s.clock.ms + ms).toISOString(),
});
const listResources = async (s: AuditScenario) =>
	(
		await s.cloud.signAndSend(
			"directory.listResources",
			{ tenantId: TENANT, type: "project", limit: 10 },
			window(s),
		)
	).id;
const acknowledged = (s: AuditScenario, id: string) =>
	s.until(() =>
		s.frames().find((frame) => frame.type === "command.ack" && frame.envelopeId === id),
	);

describe("one read at a time", () => {
	// Tests 57 and 58.
	test("refuses a second, beside which other reads run", async () => {
		const held = heldDirectory();
		await withAudit({ rows: many(3), overrides: { directory: held.directory } }, async (s) => {
			const gate = Promise.withResolvers<boolean>();
			s.host.authorize = () => gate.promise;
			const first = await s.send();
			await acknowledged(s, first);
			expect(refusalOf(await s.list())).toEqual(ACTIVE);
			const other = await listResources(s);
			await s.until(() => held.running.count || undefined);
			held.release();
			expect((await s.result(other)).ok).toBe(true);
			gate.resolve(true);
			expect((await s.result(first)).ok).toBe(true);
			// Test 60: the refused one took no token.
			await remaining(s, 9);
		});
	});

	// Test 58.
	test("counts among the 16 reads, and waits for none of them", async () => {
		const held = heldDirectory();
		await withAudit({ rows: many(3), overrides: { directory: held.directory } }, async (s) => {
			const running = [];
			for (let i = 0; i < 16; i++) running.push(await listResources(s));
			await s.until(() => (held.running.count === 16 ? true : undefined));
			expect(refusalOf(await s.list())).toEqual(BUSY);
			held.release();
			for (const id of running) expect((await s.result(id)).ok).toBe(true);
			await remaining(s, 10);
		});
	});

	// Test 63.
	test("is over after every outcome, for both counters", async () => {
		const held = heldDirectory();
		await withAudit(
			{ rows: many(3), overrides: { directory: held.directory, commandTimeoutMs: 100 } },
			async (s) => {
				const outcomes = [
					[() => true, undefined],
					[() => Promise.reject(new Error("host")), FAILED],
					[() => new Promise(() => undefined), BUSY],
					[
						() => {
							s.clock.ms += 15_001;
							return true;
						},
						BUSY,
					],
				] as const;
				for (const [answer, expected] of outcomes) {
					s.host.authorize = answer;
					const frame = await s.list();
					expect(frame.ok ? undefined : refusalOf(frame)).toEqual(expected);
				}
				s.host.authorize = () => true;
				expect((await s.list()).ok).toBe(true);
				const running = [];
				for (let i = 0; i < 16; i++) running.push(await listResources(s));
				await s.until(() => (held.running.count === 16 ? true : undefined));
				held.release();
				for (const id of running) await s.result(id);
			},
		);
	});

	test("is waited for by stop()", async () => {
		const s = await auditScenario({ rows: many(3) });
		try {
			const gate = Promise.withResolvers<boolean>();
			s.host.authorize = () => gate.promise;
			await acknowledged(s, await s.send());
			let stopped = false;
			const stopping = s.connector.stop().then(() => {
				stopped = true;
			});
			await s.settle();
			expect(stopped).toBe(false);
			gate.resolve(true);
			await stopping;
			// The page was finished; its connection was gone.
			expect(s.events("command")).toMatchObject([{ outcome: "answered" }]);
		} finally {
			await s.dispose();
		}
	});
});

describe("the rate", () => {
	// Test 59.
	test("is ten at once, then one a second", () =>
		withAudit({ rows: many(3) }, async (s) => {
			await remaining(s, 10);
			s.clock.ms += 999;
			await remaining(s, 0, 1);
			s.clock.ms += 1;
			await remaining(s, 1);
			s.clock.ms += 60_000;
			await remaining(s, 10);
		}));

	// Test 60.
	test("counts a request that authorize refuses", () =>
		withAudit({ rows: many(3) }, async (s) => {
			s.host.authorize = () => false;
			for (let i = 0; i < 4; i++) expect(refusalOf(await s.list())).toEqual(NOT_AUTHORIZED);
			s.host.authorize = () => true;
			await remaining(s, 6);
		}));

	// Test 61.
	test("gives nothing for a clock set back", () =>
		withAudit({ rows: many(3) }, async (s) => {
			await remaining(s, 10);
			s.clock.ms -= 10_000;
			await remaining(s, 0);
			s.clock.ms += 10_000;
			await remaining(s, 0);
			s.clock.ms += 1_000;
			await remaining(s, 1);
		}));

	// Test 61, the invalid sample at admission.
	test("is not charged, and nothing is forgotten, when the clock fails at admission", () =>
		withAudit({ rows: many(3) }, async (s) => {
			const changed = await s.cloud.signAndSend("sharing.execute", grant(DANA), {
				...window(s, 60_000),
				seq: 1,
			});
			expect((await s.result(changed.id)).ok).toBe(true);
			const read = await s.send();
			expect((await s.result(read)).ok).toBe(true);
			s.log.length = 0;

			for (const id of [undefined, read, changed.id]) {
				const clock = clockFrom(s, 2);
				const sent = await s.send({}, id === undefined ? {} : { id });
				expect(refusalOf(await s.result(sent))).toEqual(CLOCK_SKEW);
				await s.settle(5);
				clock.restore();
				expect(clock.samples).toBe(2);
			}
			expect(s.frames().map((frame) => frame.type)).toEqual(
				Array.from({ length: 3 }, () => "command.result"),
			);
			expect(JSON.stringify(s.log)).not.toContain("ZodError");
			s.log.length = 0;
			// Answered from what is stored: a change that ran again would be acknowledged first.
			s.cloud.send(changed as never);
			expect((await s.result(changed.id)).ok).toBe(true);
			expect(s.frames().map((frame) => frame.type)).toEqual(["command.result"]);
			s.log.length = 0;
			// The read is still known too: other parameters under its ID are a mismatch, not a command.
			expect(refusalOf(await s.list({ limit: 1 }, { id: read }))).toMatchObject({
				code: "DUPLICATE_MISMATCH",
			});
			expect(s.frames().map((frame) => frame.type)).toEqual(["command.result"]);
			await remaining(s, 9);
		}));
});

describe("what takes a token", () => {
	const sign = async (
		s: AuditScenario,
		key: SigningKeyPair,
		values: Partial<CommandParams<"audit.list">> = {},
	) =>
		signEnvelope(
			{
				type: "command",
				v: 1,
				id: `rcmd_${crypto.randomUUID().replaceAll("-", "")}`,
				kid: key.kid,
				commandId: null,
				seq: 0,
				environmentId: ENVIRONMENT,
				...window(s),
				name: "audit.list",
				params: s.params(values),
			} as Omit<Command, "sig">,
			key.privateKey,
		);

	// Test 80.
	test("nothing that is refused before admission", () => {
		const held = heldDirectory();
		return withAudit({ rows: many(3), overrides: { directory: held.directory } }, async (s) => {
			const code = async (id: string) => (refusalOf(await s.result(id)) as { code: string }).code;
			for (const [frame, expected] of [
				[{ ...(await sign(s, s.key)), params: s.params({ limit: 7 }) }, "BAD_SIGNATURE"],
				[await sign(s, await generateSigningKeyPair()), "UNKNOWN_KEY"],
			] as const) {
				s.cloud.send(frame as never);
				expect(await code((frame as Command).id)).toBe(expected);
				// The connector drops such a connection and comes back.
				await s.until(() => s.events("disconnected").at(0));
				await s.ready();
			}
			const other = await s.send({}, { environmentId: "env_other" });
			expect(await code(other)).toBe("WRONG_ENVIRONMENT");
			const past = new Date(T0 - 60_000).toISOString();
			const old = await s.send({}, { issuedAt: past, expiresAt: past });
			expect(await code(old)).toBe("COMMAND_EXPIRED");
			expect(await code(await s.send({}, { windowMs: 15_001 }))).toBe("COMMAND_EXPIRED");
			const used = await listResources(s);
			await s.until(() => held.running.count || undefined);
			held.release();
			await s.result(used);
			const mismatch = await s.list({}, { id: used });
			expect(refusalOf(mismatch)).toEqual({ code: "DUPLICATE_MISMATCH", retryable: false });
			await remaining(s, 10);
		});
	});

	test("one for each command admitted, whatever comes of it", () =>
		withAudit({ rows: many(3) }, async (s) => {
			const gate = Promise.withResolvers<boolean>();
			s.host.authorize = () => gate.promise;
			const id = await s.send();
			await acknowledged(s, id);
			expect(refusalOf(await s.resend(id))).toEqual(BUSY);
			gate.resolve(true);
			expect((await s.result(id, 2)).ok).toBe(true);
			await remaining(s, 9);
			s.clock.ms += 5_000;
			// A repeat runs again.
			expect((await s.resend(id)).ok).toBe(true);
			s.host.authorize = () => false;
			expect(refusalOf(await s.resend(id))).toEqual(NOT_AUTHORIZED);
			s.host.authorize = () => true;
			s.world.tap.before = () => {
				throw new Error("driver");
			};
			expect(refusalOf(await s.list())).toEqual(FAILED);
			s.world.tap.before = () => undefined;
			await remaining(s, 2);
		}));
});

describe("the lookback", () => {
	const from = Date.parse(RANGE.from);
	/** The floor stands at the start of the range at T0. */
	const maxLookbackMs = T0 - from;
	const tooOld = (floor: number) => ({
		code: "INVALID_PARAMS",
		retryable: false,
		details: { code: "LOOKBACK", earliestFrom: new Date(floor).toISOString() },
	});

	// Tests 64 and 66.
	test("allows its floor and refuses anything older, as instants", () =>
		withAudit({ rows: many(3), auditRead: { maxLookbackMs } }, async (s) => {
			for (const allowed of [
				RANGE.from,
				"2026-01-02T02:00:00.000000000+02:00",
				"2026-01-01T23:00:00-01:00",
			])
				expect((await s.page({ range: { ...RANGE, from: allowed } })).events).toHaveLength(3);
			s.world.tap.attempts = 0;
			for (const refused of [
				"2026-01-01T23:59:59.999Z",
				"2026-01-01T23:59:59.999999999Z",
				"2026-01-02T00:59:59+01:00",
				"0001-01-01T00:00:00Z",
			]) {
				const frame = await s.list({ range: { ...RANGE, from: refused } });
				expect(refusalOf(frame)).toEqual(tooOld(from));
			}
			expect(s.world.tap.attempts).toBe(0);
			expect(s.events("audit_read")).toEqual([]);
		}));

	// Test 65.
	test("moves on during a walk, and a cursor does not move with it", () =>
		withAudit({ rows: many(10), auditRead: { maxLookbackMs } }, async (s) => {
			const cursor = (await s.page({ limit: 2 })).nextCursor as string;
			s.clock.ms += 1_000;
			expect(refusalOf(await s.list({ limit: 2, cursor }))).toEqual(tooOld(from + 1_000));
			const range = { ...RANGE, from: new Date(from + 5_000).toISOString() };
			expect(refusalOf(await s.list({ limit: 2, cursor, range }))).toEqual(CURSOR);
			const pages = await s.walk({ limit: 2, range });
			expect(pages.flatMap(shown)).toEqual([9, 8, 7, 6, 5]);
		}));

	// Test 68.
	test.each([undefined, maxLookbackMs])("needs a clock, with a limit of %p", (limit) =>
		withAudit(
			{ rows: many(3), auditRead: limit === undefined ? {} : { maxLookbackMs: limit } },
			async (s) => {
				const clock = clockFrom(s, 3);
				expect(refusalOf(await s.list())).toEqual(CLOCK_SKEW);
				clock.restore();
				expect(s.world.tap.attempts).toBe(0);
			},
		),
	);
});

// Test 71.
test("listeners that throw change no answer", () =>
	withAudit({ rows: [row(0), row(1, { action: "unknown" })] }, async (s) => {
		for (const type of ["command", "audit_read"] as const)
			s.connector.events.on(type, () => {
				throw new Error("listener");
			});
		expect(shown(await s.page({ order: "asc", limit: 1 }))).toEqual([0]);
		expect(refusalOf(await s.list())).toMatchObject({ code: "INTERNAL", retryable: false });
		s.host.enabled = () => false;
		expect(refusalOf(await s.list())).toEqual(TENANT_NOT_ENABLED);
		s.host.enabled = () => true;
		expect(shown(await s.page({ order: "asc", limit: 1 }))).toEqual([0]);
	}));
