/**
 * What the audit stream does after a refusal: how long it waits, what ends the wait, and which
 * local mapping failures leave the outbox. The stream tests run on a fake clock with a fixed jitter.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { type AuditNackReason, AuditStream } from "../src/audit.js";
import { type ConsoleAuditOptions, INVALID_AUDIT_REASON } from "../src/index.js";
import { ENVIRONMENT, OTHER_TENANT, TENANT } from "./fixture.js";
import { scenario, until } from "./support.js";

const LEASE_MS = 60_000;
/** How long after the delay sending resumes, plus the zero-delay collection timer. */
const SLACK_MS = 60;

type Mapped = ReturnType<ConsoleAuditOptions["toEvent"]>;
interface Row {
	readonly eventId: string;
	readonly tenantId: string;
	availableAt: number;
	settled?: string;
}

const mappedOf = (eventId: string, tenantId: string): NonNullable<Mapped> => ({
	id: eventId,
	tenantId,
	resourceType: "project",
	resourceId: "prj_1",
	actor: { type: "user", id: "usr_owner" },
	action: "member.granted",
	occurredAt: "2026-01-01T00:00:00.000Z",
});

/** An outbox over the fake clock that leases rows and defers retried ones, as the SQL ones do. */
function open(
	events: readonly (readonly [eventId: string, tenantId: string])[],
	options: {
		readonly random?: () => number;
		readonly pollMs?: number;
		readonly batchSize?: number;
		readonly toEvent?: (eventId: string, tenantId: string) => unknown;
		readonly isTenantEnabled?: (tenantId: string) => boolean;
		/** How long the outbox takes to write a retry. */
		readonly retryMs?: number;
	} = {},
) {
	const rows: Row[] = events.map(([eventId, tenantId]) => ({ eventId, tenantId, availableAt: 0 }));
	const delays: number[] = [];
	const sent: { batchId: string; ids: string[]; at: number }[] = [];
	const reports: unknown[][] = [];
	const counts = { claims: 0 };
	const rowOf = (token: { eventId: string }) =>
		rows.find((row) => row.eventId === token.eventId) as Row;
	const outbox = {
		async claim({ limit, leaseMs }: { limit: number; leaseMs: number }) {
			counts.claims++;
			const now = performance.now();
			const ready = rows.filter((row) => !row.settled && row.availableAt <= now).slice(0, limit);
			return ready.map((row) => {
				row.availableAt = now + leaseMs;
				return {
					eventId: row.eventId,
					kind: "console.member.granted",
					payload: { tenantId: row.tenantId },
					deliveryToken: { environmentId: ENVIRONMENT, eventId: row.eventId, generation: "1" },
				};
			});
		},
		async acknowledge(token: { eventId: string }) {
			rowOf(token).settled = "delivered";
			return true;
		},
		async retry(token: { eventId: string }, { delayMs }: { delayMs: number }) {
			delays.push(delayMs);
			if (options.retryMs)
				await new Promise((resolve) => setTimeout(resolve, options.retryMs as number));
			rowOf(token).availableAt = performance.now() + delayMs;
			return true;
		},
		async quarantine(token: { eventId: string }, { reason }: { reason: string }) {
			rowOf(token).settled = reason;
			return undefined;
		},
	};
	const map = options.toEvent ?? mappedOf;
	const stream = new AuditStream(
		{
			outbox,
			toEvent: (event) =>
				map(event.eventId, (event.payload as { tenantId: string }).tenantId) as Mapped,
		},
		{ batchSize: options.batchSize ?? 32, leaseMs: LEASE_MS, pollMs: options.pollMs ?? 60_000 },
		(...report) => reports.push(report),
		options.isTenantEnabled ?? (() => true),
		ENVIRONMENT,
		options.random ?? (() => 0),
	);
	const send = (batchId: string, batch: { id: string }[]) => {
		sent.push({ batchId, ids: batch.map((event) => event.id), at: performance.now() });
		return true;
	};
	return {
		stream,
		rows,
		delays,
		sent,
		reports,
		counts,
		resume: () => stream.resume(send),
		last: () => sent.at(-1) as (typeof sent)[number],
		nack: (reason: AuditNackReason = "invalid") =>
			stream.reject((sent.at(-1) as (typeof sent)[number]).batchId, reason),
		ack: () => stream.acknowledge((sent.at(-1) as (typeof sent)[number]).batchId),
	};
}

/** Let every promise chain between two timers run. */
async function flush() {
	for (let turn = 0; turn < 60; turn++) await Promise.resolve();
}
async function advance(ms: number, step = 10) {
	await flush();
	for (let left = ms; left > 0; left -= step) {
		jest.advanceTimersByTime(Math.min(step, left));
		await flush();
	}
}

describe("backoff after a nack", () => {
	let opened: ReturnType<typeof open> | undefined;
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		opened?.stream.stop();
		opened = undefined;
		jest.useRealTimers();
	});
	async function start(...input: Parameters<typeof open>) {
		opened = open(...input);
		opened.resume();
		await advance(10);
		return opened;
	}

	test.each([
		["lowest jitter", 0, 500],
		["middle jitter", 0.5, 750],
		["highest jitter", 1, 1_000],
		["jitter below its range", -5, 1_000],
		["jitter above its range", 1.5, 1_000],
		["infinite jitter", Number.POSITIVE_INFINITY, 1_000],
		["jitter that is not a number", Number.NaN, 1_000],
		["jitter of another type", 1n as unknown as number, 1_000],
	])("%s: the first delay is within 500 to 1,000 ms", async (_name, jitter, expected) => {
		const s = await start([["e1", TENANT]], { random: () => jitter });
		const refusedAt = performance.now();
		s.nack();
		await advance(expected);
		expect(s.delays).toEqual([expected]);
		expect(s.sent).toHaveLength(1);
		// The poll is a minute away: the timer resumes sending.
		await advance(SLACK_MS);
		expect(s.sent).toHaveLength(2);
		expect(s.last().ids).toEqual(["e1"]);
		expect(s.last().at - refusedAt).toBeGreaterThan(expected);
	});

	test("each consecutive nack doubles the base up to 300,000 ms; an ack starts over", async () => {
		const s = await start(
			[
				["e1", TENANT],
				["e2", TENANT],
			],
			{ random: () => 1 },
		);
		const expected = [
			1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
		];
		for (const [index, delayMs] of expected.entries()) {
			expect(s.sent).toHaveLength(index + 1);
			s.nack();
			await advance(delayMs, 500);
			expect(s.sent).toHaveLength(index + 1);
			await advance(SLACK_MS);
		}
		expect(s.delays).toEqual(expected.flatMap((delayMs) => [delayMs, delayMs]));
		s.ack();
		await advance(10);
		expect(s.rows.map((row) => row.settled)).toEqual(["delivered", "delivered"]);

		s.rows.push({ eventId: "e3", tenantId: TENANT, availableAt: 0 });
		await advance(60_000, 500);
		expect(s.last().ids).toEqual(["e3"]);
		s.nack();
		await flush();
		expect(s.delays.at(-1)).toBe(1_000);
	});

	test("the poll claims nothing before the delay ends", async () => {
		const s = await start([["e1", TENANT]], { pollMs: 100, random: () => 1 });
		s.nack();
		// A row that is ready now would be sent by any pass that ran.
		s.rows.push({ eventId: "e2", tenantId: TENANT, availableAt: 0 });
		const claims = s.counts.claims;
		await advance(1_000);
		expect(s.counts.claims).toBe(claims);
		expect(s.sent).toHaveLength(1);
		await advance(SLACK_MS);
		expect(s.last().ids).toEqual(["e1", "e2"]);
	});

	test("the wait counts from the outbox's own write, however slow it is", async () => {
		const s = await start([["e1", TENANT]], { retryMs: 300 });
		s.nack();
		await advance(800);
		expect(s.sent).toHaveLength(1);
		await advance(SLACK_MS);
		expect(s.sent).toHaveLength(2);
	});

	test("other tenants' batches of the same claim are still sent, and count as one nack", async () => {
		const s = await start([
			["a1", TENANT],
			["b1", OTHER_TENANT],
		]);
		expect(s.last().ids).toEqual(["a1"]);
		s.nack();
		await flush();
		expect(s.last().ids).toEqual(["b1"]);
		s.nack();
		await advance(10);
		expect(s.delays).toEqual([500, 500]);
		await advance(500 + SLACK_MS);
		// The second pass: one tenant's rejected event does not keep the other's from delivery.
		expect(s.last().ids).toEqual(["a1"]);
		s.nack();
		await flush();
		expect(s.last().ids).toEqual(["b1"]);
		s.ack();
		await advance(10);
		expect(s.delays).toEqual([500, 500, 1_000]);
		expect(s.rows.map((row) => row.settled)).toEqual([undefined, "delivered"]);
		// The ack does not end the rejected event's wait, nor leave it to the poll a minute away.
		const passes = s.sent.length;
		await advance(990);
		expect(s.sent).toHaveLength(passes);
		await advance(SLACK_MS);
		expect(s.sent).toHaveLength(passes + 1);
		expect(s.last().ids).toEqual(["a1"]);
		// Nor does it start the backoff over.
		s.nack();
		await flush();
		expect(s.delays.at(-1)).toBe(2_000);
	});

	test("a rejected event backs off to 300,000 ms while another tenant's events are acknowledged", async () => {
		const s = await start(
			[
				["a1", TENANT],
				["b0", OTHER_TENANT],
			],
			{ random: () => 1 },
		);
		const expected = [
			1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
		];
		for (const [index, delayMs] of expected.entries()) {
			expect(s.last().ids).toEqual(["a1"]);
			s.nack();
			await flush();
			expect(s.last().ids).toEqual([`b${index}`]);
			s.ack();
			await flush();
			s.rows.push({ eventId: `b${index + 1}`, tenantId: OTHER_TENANT, availableAt: 0 });
			expect(s.delays.at(-1)).toBe(delayMs);
			await advance(delayMs, 500);
			expect(s.counts.claims).toBe(index + 1);
			await advance(SLACK_MS);
			expect(s.counts.claims).toBe(index + 2);
		}
		expect(s.delays).toEqual(expected);

		// A pass with acks only starts it over.
		s.ack();
		await flush();
		s.ack();
		s.rows.push({ eventId: "a2", tenantId: TENANT, availableAt: 0 });
		await advance(10);
		expect(s.last().ids).toEqual(["a2"]);
		s.nack();
		await flush();
		expect(s.delays.at(-1)).toBe(1_000);
	});

	test.each([1, 10])(
		"a console that rejects every batch of %d tenants reaches the ceiling on the tenth pass",
		async (tenants) => {
			const s = await start(
				Array.from({ length: tenants }, (_, index) => [`e${index}`, `tenant_${index}`] as const),
				{ random: () => 1 },
			);
			const steps: number[] = [];
			while (steps.length < 11) {
				for (let batch = 0; batch < tenants; batch++) {
					s.nack();
					await flush();
				}
				const pass = s.delays.slice(-tenants);
				const delayMs = pass[0] as number;
				expect(s.delays).toHaveLength(tenants * (steps.length + 1));
				expect(new Set(pass)).toEqual(new Set([delayMs]));
				steps.push(delayMs);
				await advance(delayMs + SLACK_MS, 500);
				await advance(10);
			}
			expect(steps).toEqual([
				1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
			]);
		},
	);

	test("a pass that claims nothing neither grows the backoff nor starts it over", async () => {
		const s = await start([["e1", TENANT]], { pollMs: 5_000, random: () => 1 });
		s.nack();
		await flush();
		(s.rows[0] as Row).settled = "removed";
		await advance(20_000, 500);
		expect(s.counts.claims).toBeGreaterThan(3);
		expect(s.sent).toHaveLength(1);
		s.rows.push({ eventId: "e2", tenantId: TENANT, availableAt: 0 });
		await advance(5_000, 500);
		expect(s.last().ids).toEqual(["e2"]);
		s.nack();
		await flush();
		expect(s.delays).toEqual([1_000, 2_000]);
	});

	test("a full claim with a nack and an ack leaves the queued events until the wait ends", async () => {
		const s = await start(
			[
				["a1", TENANT],
				["b1", OTHER_TENANT],
				["b2", OTHER_TENANT],
				["b3", OTHER_TENANT],
			],
			{ batchSize: 2, pollMs: 100 },
		);
		s.nack();
		await flush();
		s.ack();
		await advance(500);
		expect(s.counts.claims).toBe(1);
		expect(s.sent.map((batch) => batch.ids)).toEqual([["a1"], ["b1"]]);
		await advance(SLACK_MS);
		expect(s.counts.claims).toBe(2);
		expect(s.last().ids).toEqual(["a1"]);
	});

	test.each([
		["nack then ack", ["a1", "b1"]],
		["ack then nack", ["b1", "a1"]],
	])("%s in one claim: same count, same wait, a timer armed", async (_name, order) => {
		const s = await start(
			order.map((id) => [id, id === "a1" ? TENANT : OTHER_TENANT] as const),
			{ random: () => 1 },
		);
		// A first pass with nacks only, so that an ack has a count to reset.
		s.nack();
		await flush();
		s.nack();
		await advance(1_000 + SLACK_MS);
		const secondPassAt = performance.now();
		expect(s.counts.claims).toBe(2);
		for (const id of order) {
			expect(s.last().ids).toEqual([id]);
			if (id === "a1") s.nack();
			else s.ack();
			await flush();
		}
		expect(jest.getTimerCount()).toBe(2);
		await advance(2_000);
		expect(s.counts.claims).toBe(2);
		await advance(SLACK_MS);
		expect(s.last().ids).toEqual(["a1"]);
		expect(s.last().at - secondPassAt).toBeLessThanOrEqual(2_000 + SLACK_MS);
		s.nack();
		await flush();
		expect(s.delays).toEqual([1_000, 1_000, 2_000, 4_000]);
	});

	test("another tenant's ack keeps the wait: nothing is claimed before it ends, then the event returns", async () => {
		const s = await start([
			["a1", TENANT],
			["b1", OTHER_TENANT],
		]);
		const refusedAt = performance.now();
		s.nack();
		await flush();
		expect(s.last().ids).toEqual(["b1"]);
		s.ack();
		await flush();
		s.rows.push({ eventId: "b2", tenantId: OTHER_TENANT, availableAt: 0 });
		await advance(500);
		expect(s.counts.claims).toBe(1);
		// The poll and the timer that replaces the ended wait.
		expect(jest.getTimerCount()).toBe(2);
		await advance(SLACK_MS);
		expect(s.counts.claims).toBe(2);
		expect(s.last().ids).toEqual(["a1"]);
		expect(s.last().at - refusedAt).toBeLessThanOrEqual(500 + SLACK_MS);
		s.ack();
		await flush();
		expect(s.last().ids).toEqual(["b2"]);
		s.ack();
		await advance(10);
		expect(s.rows.every((row) => row.settled === "delivered")).toBe(true);
		expect(jest.getTimerCount()).toBe(1);
	});

	test.each(["pause", "stop"] as const)(
		"%s after another tenant's ack leaves no timer",
		async (end) => {
			const s = await start([
				["a1", TENANT],
				["b1", OTHER_TENANT],
			]);
			s.nack();
			await flush();
			s.ack();
			s.stream[end]();
			await advance(1_000);
			expect(jest.getTimerCount()).toBe(0);
			expect(s.counts.claims).toBe(1);
		},
	);

	test.each(["not_primary", "invalid"] as const)(
		"a jitter source that throws gets the longest delay of the step: %s",
		async (reason) => {
			const s = await start([["e1", TENANT]], {
				pollMs: 100,
				random: () => {
					throw new Error("no entropy");
				},
			});
			expect(() => s.nack(reason)).not.toThrow();
			expect(s.reports).toEqual([[1, false, reason]]);
			await advance(1_000);
			expect(s.delays).toEqual([1_000]);
			expect(s.sent).toHaveLength(1);
			if (reason === "not_primary") {
				// Past the lease too: only a confirmed connection sends again.
				await advance(2 * LEASE_MS, 500);
				expect(s.sent).toHaveLength(1);
				expect(jest.getTimerCount()).toBe(0);
				s.resume();
			}
			await advance(SLACK_MS);
			expect(s.sent).toHaveLength(2);
			expect(s.last().ids).toEqual(["e1"]);
		},
	);

	test("pause and stop clear the timer; resume waits for the rest of the delay", async () => {
		const s = await start([["e1", TENANT]], { random: () => 1 });
		s.nack();
		await advance(10);
		expect(jest.getTimerCount()).toBe(2);
		s.stream.pause();
		expect(jest.getTimerCount()).toBe(0);
		await advance(400);
		s.resume();
		await advance(580);
		expect(s.sent).toHaveLength(1);
		await advance(SLACK_MS + 10);
		expect(s.sent).toHaveLength(2);

		s.nack();
		await advance(10);
		s.stream.stop();
		expect(jest.getTimerCount()).toBe(0);
		await advance(120_000, 500);
		expect(s.sent).toHaveLength(2);
	});

	test("a stop while the nacked rows are being returned arms no timer", async () => {
		const s = await start([["e1", TENANT]]);
		s.nack();
		s.stream.stop();
		await advance(120_000, 500);
		expect(s.sent).toHaveLength(1);
		expect(jest.getTimerCount()).toBe(0);
	});

	test("an ack leaves only the poll running", async () => {
		const s = await start([["e1", TENANT]]);
		s.nack();
		await advance(500 + SLACK_MS);
		s.ack();
		await advance(10);
		expect(jest.getTimerCount()).toBe(1);
		await advance(120_000, 500);
		expect(s.sent).toHaveLength(2);
	});

	test("not_primary stops sending until the stream is resumed", async () => {
		const s = await start(
			[
				["a1", TENANT],
				["b1", OTHER_TENANT],
			],
			{ pollMs: 100 },
		);
		s.nack("not_primary");
		await advance(300_000, 500);
		expect(s.sent).toHaveLength(1);
		expect(s.delays).toEqual([500]);
		expect(jest.getTimerCount()).toBe(0);
		s.resume();
		await advance(10);
		expect(s.last().ids).toEqual(["a1"]);
		expect(s.rows.every((row) => row.settled === undefined)).toBe(true);
	});

	test("a stream resumed before the delay of a not_primary nack ends waits for the rest of it", async () => {
		const s = await start([["e1", TENANT]], { random: () => 1 });
		s.nack("not_primary");
		await advance(400);
		expect(jest.getTimerCount()).toBe(0);
		s.resume();
		await flush();
		expect(jest.getTimerCount()).toBe(2);
		await advance(600);
		expect(s.counts.claims).toBe(1);
		// The poll is a minute away: the retry timer resumes sending.
		await advance(SLACK_MS);
		expect(s.sent).toHaveLength(2);
		expect(s.last().ids).toEqual(["e1"]);
	});

	test("the reason is reported; no nack settles an event for good", async () => {
		const s = await start([["e1", TENANT]]);
		for (let count = 0; count < 12; count++) {
			s.nack("invalid");
			while (s.sent.length === count + 1) await advance(1_000, 1_000);
		}
		expect(s.rows[0]?.settled).toBeUndefined();
		expect(s.reports).toEqual(Array.from({ length: 12 }, () => [1, false, "invalid"]));
		s.ack();
		expect(s.reports.at(-1)).toEqual([1, true]);
	});

	test.each([
		["a malformed event", () => ({ id: "bad" })],
		["null", () => null],
		["another event's ID", (_id: string, tenantId: string) => mappedOf("e_other", tenantId)],
	])("a mapping to %s is quarantined and the rest is sent", async (_name, broken) => {
		const s = await start(
			[
				["bad", TENANT],
				["e2", TENANT],
			],
			{ toEvent: (id, tenantId) => (id === "bad" ? broken(id, tenantId) : mappedOf(id, tenantId)) },
		);
		expect(s.sent.map((batch) => batch.ids)).toEqual([["e2"]]);
		s.ack();
		await advance(10);
		expect(s.rows.map((row) => row.settled)).toEqual([INVALID_AUDIT_REASON, "delivered"]);
	});

	test("a mapping or tenant gate that throws leaves the event for a later attempt", async () => {
		let broken = true;
		const fail = () => {
			if (broken) throw new Error("unavailable");
		};
		const s = await start(
			[
				["e_map", TENANT],
				["e_gate", OTHER_TENANT],
			],
			{
				toEvent: (id, tenantId) => {
					if (id === "e_map") fail();
					return mappedOf(id, tenantId);
				},
				isTenantEnabled: () => {
					fail();
					return true;
				},
			},
		);
		await advance(1_000);
		expect(s.sent).toEqual([]);
		expect(s.rows.map((row) => row.settled)).toEqual([undefined, undefined]);
		broken = false;
		await advance(LEASE_MS, 500);
		expect(s.sent.map((batch) => batch.ids)).toEqual([["e_map"]]);
		s.ack();
		await advance(10);
		expect(s.sent.map((batch) => batch.ids)).toEqual([["e_map"], ["e_gate"]]);
		s.ack();
		await advance(10);
		expect(s.rows.map((row) => row.settled)).toEqual(["delivered", "delivered"]);
	});
});

test("neither the retry timer nor the poll keeps the process alive", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import { AuditStream } from "./src/audit.ts";
			const token = { environmentId: "env", eventId: "e1", generation: "1" };
			let claimed = false;
			const stream = new AuditStream(
				{
					outbox: {
						// A second claim means a timer kept the process alive until it fired.
						claim: async () => claimed ? (console.log("claimed again"), []) : ((claimed = true), [{ eventId: "e1", kind: "k", payload: {}, deliveryToken: token }]),
						acknowledge: async () => true,
						retry: async () => (console.log("retried"), true),
						quarantine: async () => undefined,
					},
					toEvent: () => (${JSON.stringify(mappedOf("e1", TENANT))}),
				},
				{ batchSize: 1, leaseMs: 60000, pollMs: 60000 },
				() => undefined, () => true, "env", () => 1,
			);
			stream.resume((batchId) => (queueMicrotask(() => stream.reject(batchId, "invalid")), true));`,
		],
		{ cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "inherit", timeout: 10_000 },
	);
	expect(await new Response(child.stdout).text()).toBe("retried\n");
	expect(await child.exited).toBe(0);
}, 15_000);

describe("nacks from the console", () => {
	let current: Awaited<ReturnType<typeof scenario>> | undefined;
	afterEach(async () => {
		await current?.dispose();
		current = undefined;
	});

	test("invalid keeps the events pending, reports codes and counts only, and retries", async () => {
		const s = await scenario();
		current = s;
		await s.harness.seedOutbox(2);
		const first = await s.cloud.nextFrame("audit.batch", 3_000);
		s.cloud.send({ type: "audit.nack", v: 1, batchId: first.batchId, reason: "invalid" });
		await until(() => s.events.some((event) => event.type === "audit"));
		expect(s.events.filter((event) => event.type === "audit")).toEqual([
			{ type: "audit", sent: 2, acknowledged: false, reason: "invalid" },
		]);
		expect(await s.harness.outbox.inspectPending({ limit: 10 })).toHaveLength(2);
		expect(await s.harness.outbox.inspectDeadLetters({ limit: 10 })).toEqual([]);
		const again = await s.cloud.nextFrame("audit.batch", 2_000);
		expect(again.events).toEqual(first.events);
		s.cloud.send({ type: "audit.ack", v: 1, batchId: again.batchId });
		await until(async () => (await s.harness.outbox.inspectPending({ limit: 10 })).length === 0);
		expect(s.events.at(-1)).toEqual({ type: "audit", sent: 2, acknowledged: true });
	});

	test("not_primary stops audit batches until the console confirms the connection", async () => {
		const s = await scenario();
		current = s;
		await s.harness.seedOutbox(1);
		const first = await s.cloud.nextFrame("audit.batch", 3_000);
		s.cloud.send({ type: "audit.nack", v: 1, batchId: first.batchId, reason: "not_primary" });
		// The fixture polls every 500 ms and its delay is about as long.
		await expect(s.cloud.nextFrame("audit.batch", 1_500)).rejects.toThrow("Timed out");
		expect(s.events).toContainEqual({
			type: "audit",
			sent: 1,
			acknowledged: false,
			reason: "not_primary",
		});
		s.cloud.send({ type: "primary", v: 1, primary: true });
		expect((await s.cloud.nextFrame("audit.batch", 2_000)).events).toEqual(first.events);
	});

	/** The scenario's connector with the longest jitter, and the default poll unless one is given. */
	async function slowest(pollMs?: number) {
		const s = await scenario();
		current = s;
		// Seeded while no connector runs, so that the first pass finds the event whatever the poll.
		await s.connector.stop();
		await s.harness.seedOutbox(1);
		await s.restart({
			audit: {
				outbox: s.harness.outbox,
				toEvent: (event) => s.harness.toEvent(event),
				...(pollMs === undefined ? {} : { pollMs }),
			},
			random: () => 1,
		});
		return s;
	}

	test("the longest first delay with the default poll still re-sends within 3,000 ms", async () => {
		const s = await slowest();
		const first = await s.cloud.nextFrame("audit.batch", 3_000);
		const refusedAt = performance.now();
		s.cloud.send({ type: "audit.nack", v: 1, batchId: first.batchId, reason: "invalid" });
		const again = await s.cloud.nextFrame("audit.batch", 3_000);
		expect(again.events).toEqual(first.events);
		expect(performance.now() - refusedAt).toBeGreaterThanOrEqual(1_000);
	});

	test("a primary frame before the delay ends does not shorten it, nor leave it to the poll", async () => {
		const s = await slowest(60_000);
		const first = await s.cloud.nextFrame("audit.batch", 3_000);
		const refusedAt = performance.now();
		s.cloud.send({ type: "audit.nack", v: 1, batchId: first.batchId, reason: "not_primary" });
		s.cloud.send({ type: "primary", v: 1, primary: true });
		const again = await s.cloud.nextFrame("audit.batch", 3_000);
		expect(again.events).toEqual(first.events);
		expect(performance.now() - refusedAt).toBeGreaterThanOrEqual(1_000);
	});
});
