import { afterEach, describe, expect, test } from "bun:test";
import { generateSigningKeyPair, type SigningKeyPair } from "@rolebook/connector-protocol";
import { FakeCloud } from "@rolebook/connector-protocol/testing";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { createGuardedAuthorizer, createGuardrails, type Guardrails } from "@rolebook/guardrails";
import {
	GUARDRAILS_KEY,
	guardrailsHash,
	guardrailsInternals,
	storedGuardrails,
} from "../src/guardrails.js";
import {
	type ConnectorStateStore,
	type ConsoleConnector,
	type ConsoleConnectorOptions,
	type ConsoleGuardrails,
	type ConsoleGuardrailsOptions,
	ConsoleGuardrailsUnavailable,
	createConsoleConnector,
	createConsoleGuardrails,
	createMemoryConnectorStateStore,
	createSqlConnectorStateStore,
} from "../src/index.js";
import { CONSOLE, ENVIRONMENT, openHarness, SERVICE_KEY, schema } from "./fixture.js";
import { until } from "./support.js";

const document = (...ids: string[]) => ({
	format: "rolebook.guardrails/1" as const,
	policies: ids.map((id) => ({
		id,
		name: `Block deploys (${id})`,
		status: "enforced" as const,
		when: [{ field: "permission", operator: "isAnyOf" as const, values: ["service:deploy"] }],
		effect: { type: "block" as const },
	})),
});
const params = (number: number, ...ids: string[]) => {
	const set = document(...ids);
	return { number, hash: guardrailsHash(set), document: set };
};
const record = (number: number, ...ids: string[]) => storedGuardrails(params(number, ...ids));
const ids = (guardrails: Guardrails) => guardrails.set.policies.map((policy) => policy.id);

/** A monotonic clock a test moves by hand. */
function clock() {
	let at = 1_000;
	return {
		now: () => at,
		advance(ms: number) {
			at += ms;
		},
	};
}
const memory = () => createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
function instance(
	state: Pick<ConnectorStateStore, "read">,
	options: Partial<ConsoleGuardrailsOptions<Guardrails>> = {},
) {
	return createConsoleGuardrails({ compile: createGuardrails, state, ...options });
}

const corePolicy = definePolicy({
	version: "4.0.0",
	resources: { service: { actions: ["deploy"] } },
	roles: {
		deployer: { scope: "service", rules: [{ effect: "allow", permission: "service:deploy" }] },
	},
});
/** One deploy check by someone whose role allows it, through the guardrails an instance runs. */
function guardedCheck(guardrails: ConsoleGuardrails<Guardrails>) {
	const resource = trustedResource({ type: "service", id: "billing" }, [], {});
	const subject = { type: "user", id: "alice" };
	return () =>
		createGuardedAuthorizer(createAuthorizer(corePolicy), guardrails.current)
			.bind({
				subject,
				principals: [],
				context: {},
				assignments: [
					{ subject, role: "deployer", scope: { resource: resource.ref, appliesTo: "self" } },
				],
			})
			.check({ permission: "service:deploy", resource });
}

describe("the guardrails a process runs", () => {
	test("nothing is run before the store was read", () => {
		const guardrails = instance(memory());
		expect(guardrails.active).toBeUndefined();
		expect(() => guardrails.current()).toThrow(ConsoleGuardrailsUnavailable);
		expect(() => guardrails.current()).toThrow("Guardrails are not loaded");
	});

	test("a store with no record runs the empty set", async () => {
		const guardrails = instance(memory());
		await guardrails.load();
		expect(guardrails.active).toBeNull();
		expect(ids(guardrails.current())).toEqual([]);
		// An absent record read again is agreement.
		await guardrails.load();
		expect(guardrails.active).toBeNull();
	});

	test("a recorded set is run, and a newer one replaces it on the next read", async () => {
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(3, "a"));
		const guardrails = instance(state);
		await guardrails.load();
		expect(guardrails.active).toEqual({ number: 3, hash: params(3, "a").hash });
		expect(ids(guardrails.current())).toEqual(["a"]);
		await state.write(GUARDRAILS_KEY, record(4, "a", "b"));
		// Until the read, this process still runs what it read last.
		expect(ids(guardrails.current())).toEqual(["a"]);
		await guardrails.load();
		expect(guardrails.active).toEqual({ number: 4, hash: params(4, "a", "b").hash });
		expect(ids(guardrails.current())).toEqual(["a", "b"]);
	});

	test("the record is stored as one canonical string", () => {
		const set = { policies: [], format: "rolebook.guardrails/1" };
		// Keys sorted, no whitespace, whatever order the record was built in.
		expect(storedGuardrails({ hash: "ab", document: set, number: 2 })).toBe(
			'{"document":{"format":"rolebook.guardrails/1","policies":[]},"hash":"ab","number":2}',
		);
	});

	test("a set that is not confirmed within maxStaleMs is not run", async () => {
		const time = clock();
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		const guardrails = instance(state, { now: time.now, refreshMs: 1_000, maxStaleMs: 5_000 });
		await guardrails.load();
		time.advance(5_000);
		expect(ids(guardrails.current())).toEqual(["a"]);
		time.advance(1);
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
		// The last loaded set is still named while it is not run.
		expect(guardrails.active?.number).toBe(1);
		await guardrails.load();
		expect(ids(guardrails.current())).toEqual(["a"]);
	});

	test("a read is dated from before it began", async () => {
		const time = clock();
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		const guardrails = instance(
			{
				// The store answers four seconds after it was asked.
				read: async (key) => {
					const value = await state.read(key);
					time.advance(4_000);
					return value;
				},
			},
			{ now: time.now, refreshMs: 1_000, maxStaleMs: 5_000 },
		);
		await guardrails.load();
		time.advance(1_000);
		expect(ids(guardrails.current())).toEqual(["a"]);
		time.advance(1);
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
	});

	test("a failed read leaves the last set in force until it goes stale, and is reported once", async () => {
		const time = clock();
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		let failing = false;
		const errors: unknown[] = [];
		const guardrails = instance(
			{ read: (key) => (failing ? Promise.reject(new Error("down")) : state.read(key)) },
			{
				now: time.now,
				refreshMs: 1_000,
				maxStaleMs: 5_000,
				// A handler that answers with a rejected promise is not waited for.
				onError: (error) => {
					errors.push(error);
					return Promise.reject(new Error("handler")) as unknown as undefined;
				},
			},
		);
		await guardrails.load();
		failing = true;
		time.advance(4_000);
		// Two callers share the one read, and it is reported once.
		const both = Promise.allSettled([guardrails.load(), guardrails.load()]);
		await expect(guardrails.load()).rejects.toThrow("down");
		expect((await both).map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
		expect(errors.map(String)).toEqual(["Error: down"]);
		expect(ids(guardrails.current())).toEqual(["a"]);
		time.advance(1_001);
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
	});

	test("a record that is not one, or not the document its hash names, is not run", async () => {
		const good = params(2, "a");
		for (const raw of [
			"{",
			"null",
			"7",
			JSON.stringify({ hash: good.hash, document: good.document }),
			JSON.stringify({ ...good, number: -1 }),
			JSON.stringify({ ...good, number: 1.5 }),
			JSON.stringify({ ...good, number: "2" }),
			JSON.stringify({ ...good, hash: "abc" }),
			JSON.stringify({ ...good, hash: 7 }),
			JSON.stringify({ number: 2, hash: good.hash }),
		]) {
			const state = memory();
			await state.write(GUARDRAILS_KEY, raw);
			const guardrails = instance(state);
			await expect(guardrails.load()).rejects.toThrow("Invalid stored guardrails");
			expect(() => guardrails.current()).toThrow("Guardrails are not loaded");
		}
		const state = memory();
		await state.write(GUARDRAILS_KEY, JSON.stringify({ ...good, document: document("other") }));
		const guardrails = instance(state);
		await expect(guardrails.load()).rejects.toThrow("Stored guardrails do not match their hash");
		expect(() => guardrails.current()).toThrow("Guardrails are not loaded");
	});

	test("a record the compiler refuses is not run, and a compiler must answer at once", async () => {
		const state = memory();
		const refused = { format: "rolebook.guardrails/1", policies: [{ id: "Not an ID" }] };
		await state.write(
			GUARDRAILS_KEY,
			storedGuardrails({ number: 1, hash: guardrailsHash(refused), document: refused }),
		);
		const guardrails = instance(state);
		await expect(guardrails.load()).rejects.toThrow("policies[0]");
		expect(() => guardrails.current()).toThrow("Guardrails are not loaded");
		// A compiler that answers later could refuse a set after it was run.
		const later = memory();
		await later.write(GUARDRAILS_KEY, record(1, "a"));
		for (const compile of [
			async (value: unknown) => createGuardrails(value),
			async () => Promise.reject(new Error("refused later")),
		]) {
			const eventual = createConsoleGuardrails({ compile, state: later });
			await expect(eventual.load()).rejects.toThrow(
				"The guardrails compiler must answer synchronously",
			);
			expect(() => eventual.current()).toThrow("Guardrails are not loaded");
		}
	});

	test("a store that went back is not followed, and the set it no longer confirms goes stale", async () => {
		for (const older of [record(4, "old"), undefined]) {
			const time = clock();
			let held: string | undefined = record(5, "new");
			const errors: string[] = [];
			const guardrails = instance(
				{ read: async () => held },
				{
					now: time.now,
					refreshMs: 1_000,
					maxStaleMs: 5_000,
					onError: (error) => void errors.push(String(error)),
				},
			);
			await guardrails.load();
			// A restored database: an older record, or none.
			held = older;
			time.advance(3_000);
			await expect(guardrails.load()).rejects.toThrow(
				"The stored guardrails are older than the set this process runs",
			);
			expect(guardrails.active?.number).toBe(5);
			expect(ids(guardrails.current())).toEqual(["new"]);
			// Reads keep succeeding, and none of them confirms the set this process runs.
			time.advance(2_001);
			await expect(guardrails.load()).rejects.toThrow("older");
			expect(() => guardrails.current()).toThrow("Guardrails are stale");
			expect(errors).toHaveLength(2);
			// The record catching up is agreement again.
			held = record(5, "new");
			await guardrails.load();
			expect(ids(guardrails.current())).toEqual(["new"]);
		}
	});

	test("the same number under another hash, or another document, is refused and not confirmed", async () => {
		const time = clock();
		let held = record(5, "a");
		const guardrails = instance(
			{ read: async () => held },
			{ now: time.now, refreshMs: 1_000, maxStaleMs: 5_000 },
		);
		await guardrails.load();
		// Each bad read comes later than the last agreement, so one that confirmed would show.
		time.advance(2_000);
		held = record(5, "b");
		await expect(guardrails.load()).rejects.toThrow("Stored guardrails changed under their number");
		// The same number and hash over a document that hash does not name.
		time.advance(2_000);
		held = JSON.stringify({ ...params(5, "a"), document: document("b") });
		await expect(guardrails.load()).rejects.toThrow("Stored guardrails do not match their hash");
		expect(ids(guardrails.current())).toEqual(["a"]);
		// Stale five seconds after the one read that agreed, not after either bad one.
		time.advance(1_001);
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
		// The same record written another way is the same set.
		held = JSON.stringify(params(5, "a"), null, 2);
		await guardrails.load();
		expect(ids(guardrails.current())).toEqual(["a"]);
	});

	test("an activation in this process is run at once and is not undone by an older read", async () => {
		const time = clock();
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		let release: (() => void) | undefined;
		let hold: Promise<void> | undefined;
		const errors: unknown[] = [];
		const guardrails = instance(
			{
				// The read sees the store as it was, and answers only after the activation.
				read: async (key) => {
					const value = await state.read(key);
					await hold;
					return value;
				},
			},
			{ now: time.now, onError: (error) => void errors.push(error) },
		);
		await guardrails.load();
		const internals = guardrailsInternals(guardrails);
		if (!internals) throw new Error("an instance has internals");
		for (const older of [record(1, "a"), undefined]) {
			hold = new Promise<void>((resolve) => {
				release = resolve;
			});
			if (older === undefined) await state.write(GUARDRAILS_KEY, "{");
			const reading = guardrails.load();
			const next = (guardrails.active?.number ?? 0) + 1;
			internals.adopt(
				{ number: next, hash: params(next, "b").hash },
				createGuardrails(document("b")),
				record(next, "b"),
				time.now(),
			);
			expect(ids(guardrails.current())).toEqual(["b"]);
			release?.();
			if (older === undefined) await expect(reading).rejects.toThrow("Invalid stored guardrails");
			else await reading;
			expect(guardrails.active?.number).toBe(next);
			expect(ids(guardrails.current())).toEqual(["b"]);
		}
		// The overtaken read of an older record was not a failure.
		expect(errors).toHaveLength(1);
		// A lower number, or another set under the same number, changes nothing and confirms nothing.
		const before = guardrails.active;
		time.advance(60_001);
		expect(
			internals.adopt(
				{ number: 1, hash: params(1, "a").hash },
				createGuardrails(document("a")),
				"x",
				time.now(),
			),
		).toBe(false);
		expect(
			internals.adopt(
				{ number: before?.number ?? 0, hash: "0".repeat(64) },
				createGuardrails(document("a")),
				"x",
				time.now(),
			),
		).toBe(false);
		expect(guardrails.active).toEqual(before);
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
	});

	test("an activation read while a later store read is overtaken leaves an absent record alone", async () => {
		// No record yet; a read is in flight when this process activates its first set.
		let release: (() => void) | undefined;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const guardrails = instance({
			read: async () => {
				await hold;
				return undefined;
			},
		});
		const reading = guardrails.load();
		guardrailsInternals(guardrails)?.adopt(
			{ number: 1, hash: params(1, "a").hash },
			createGuardrails(document("a")),
			record(1, "a"),
			performance.now(),
		);
		release?.();
		await reading;
		expect(guardrails.active?.number).toBe(1);
		expect(ids(guardrails.current())).toEqual(["a"]);
	});

	test("reads in flight are shared, a slow read fails, and a call still running is not joined", async () => {
		let reads = 0;
		const state = memory();
		const guardrails = instance({
			read: (key) => {
				reads++;
				return state.read(key);
			},
		});
		await Promise.all([guardrails.load(), guardrails.load(), guardrails.load()]);
		expect(reads).toBe(1);
		await guardrails.load();
		expect(reads).toBe(2);
		let calls = 0;
		let finish: ((value: undefined) => void) | undefined;
		const hung = instance(
			{
				read: () => {
					calls++;
					return new Promise<undefined>((resolve) => {
						finish = resolve;
					});
				},
			},
			{ refreshMs: 100 },
		);
		await expect(hung.load()).rejects.toThrow("Call timed out");
		// The store call that was given up on has not answered: no second one is sent after it.
		await expect(hung.load()).rejects.toThrow("A guardrails read is still running");
		expect(calls).toBe(1);
		finish?.(undefined);
		await Bun.sleep(0);
		const next = hung.load();
		expect(calls).toBe(2);
		finish?.(undefined);
		await next;
		expect(hung.active).toBeNull();
		// A call that never answers is taken for lost after maxStaleMs, so a recovered store is read.
		const time = clock();
		const answers: ((value: undefined) => void)[] = [];
		const lost = instance(
			{
				read: () =>
					new Promise<undefined>((resolve) => {
						answers.push(resolve);
					}),
			},
			{ now: time.now, refreshMs: 100, maxStaleMs: 1_000 },
		);
		const refused = "A guardrails read is still running";
		await expect(lost.load()).rejects.toThrow("Call timed out");
		time.advance(1_000);
		await expect(lost.load()).rejects.toThrow(refused);
		expect(answers).toHaveLength(1);
		// One more call once the first is that old. It hangs too.
		time.advance(1);
		await expect(lost.load()).rejects.toThrow("Call timed out");
		expect(answers).toHaveLength(2);
		// The first call answering late does not make room for a third: the second is still out.
		answers[0]?.(undefined);
		await Bun.sleep(0);
		await expect(lost.load()).rejects.toThrow(refused);
		expect(answers).toHaveLength(2);
		// The second answers, and the store is read again.
		answers[1]?.(undefined);
		await Bun.sleep(0);
		const reading = lost.load();
		expect(answers).toHaveLength(3);
		answers[2]?.(undefined);
		await reading;
		expect(lost.active).toBeNull();
		// A clock that cannot be read shows no call to be old, so it makes room for none.
		let at: unknown = Number.NaN;
		let blindCalls = 0;
		const blind = instance(
			{
				read: () => {
					blindCalls++;
					return new Promise<undefined>(() => {});
				},
			},
			{ now: () => at as number, refreshMs: 100, maxStaleMs: 300 },
		);
		await expect(blind.load()).rejects.toThrow("Call timed out");
		for (let attempt = 0; attempt < 2; attempt++)
			await expect(blind.load()).rejects.toThrow(refused);
		expect(blindCalls).toBe(1);
		// The clock's first reading: a call made before it has no known age, and is taken for lost.
		at = 0;
		await expect(blind.load()).rejects.toThrow("Call timed out");
		expect(blindCalls).toBe(2);
		// That second call is dated, and no reading or lack of one makes room before it is old.
		for (const reading of [300, Number.NaN, Number.POSITIVE_INFINITY]) {
			at = reading;
			await expect(blind.load()).rejects.toThrow(refused);
		}
		expect(blindCalls).toBe(2);
		at = 301;
		await expect(blind.load()).rejects.toThrow("Call timed out");
		expect(blindCalls).toBe(3);
		// A store that throws instead of answering is a failed read like any other.
		const broken = instance({
			read: () => {
				throw new Error("no connection");
			},
		});
		await expect(broken.load()).rejects.toThrow("no connection");
		await expect(broken.load()).rejects.toThrow("no connection");
	});

	test("a clock that goes back or is not a number confirms nothing", async () => {
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		let at: unknown = 0;
		const guardrails = instance(state, {
			now: () => at as number,
			refreshMs: 100,
			maxStaleMs: 300,
		});
		await guardrails.load();
		at = 301;
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
		// Going back does not bring a stale set back.
		at = 290;
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
		for (const broken of [Number.NaN, Number.POSITIVE_INFINITY, "now", undefined]) {
			// A read dated by a clock that cannot be read confirms nothing: the set is still stale
			// once the clock works again.
			at = broken;
			await guardrails.load();
			expect(() => guardrails.current()).toThrow("Guardrails are stale");
			at = 302;
			expect(() => guardrails.current()).toThrow("Guardrails are stale");
		}
		await guardrails.load();
		expect(ids(guardrails.current())).toEqual(["a"]);
		// A set loaded while the clock could not be read was never confirmed, and does not run on
		// the confirmation of the set it replaced.
		at = Number.NaN;
		await state.write(GUARDRAILS_KEY, record(2, "b"));
		await guardrails.load();
		expect(guardrails.active?.number).toBe(2);
		at = 310;
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
		await guardrails.load();
		expect(ids(guardrails.current())).toEqual(["b"]);
		// The same for a process whose first read was dated by such a clock.
		at = Number.NaN;
		const cold = instance(state, { now: () => at as number });
		await cold.load();
		at = 320;
		expect(cold.active?.number).toBe(2);
		expect(() => cold.current()).toThrow("Guardrails are stale");
	});

	test("a set starts from its own observation, not from the one it replaced", async () => {
		const time = clock();
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		const guardrails = instance(state, { now: time.now, refreshMs: 1_000, maxStaleMs: 5_000 });
		const internals = guardrailsInternals(guardrails);
		const observed = time.now();
		await guardrails.load();
		// Set 1 is confirmed again four seconds later.
		time.advance(4_000);
		await guardrails.load();
		// Set 2 was written when set 1 was first read, and its answer arrives only now.
		expect(
			internals?.adopt(
				{ number: 2, hash: params(2, "b").hash },
				createGuardrails(document("b")),
				record(2, "b"),
				observed,
			),
		).toBe(true);
		expect(ids(guardrails.current())).toEqual(["b"]);
		// Five seconds after that write, whatever set 1 was confirmed at.
		time.advance(1_001);
		expect(() => guardrails.current()).toThrow("Guardrails are stale");
	});

	test("the empty set is compiled from a fresh document each time", async () => {
		const handed: { policies: unknown[] }[] = [];
		const compile = (value: unknown) => {
			handed.push(value as { policies: unknown[] });
			const set = createGuardrails(value);
			// A compiler that changes the document it was handed.
			(value as { policies: unknown[] }).policies.push("changed");
			return set;
		};
		for (let process = 0; process < 2; process++) {
			const guardrails = createConsoleGuardrails({ compile, state: memory() });
			await guardrails.load();
			expect(ids(guardrails.current())).toEqual([]);
		}
		// Two documents and two lists: what one compiler did to its copy, the next never saw.
		expect(handed).toHaveLength(2);
		expect(handed[0]).not.toBe(handed[1]);
		expect(handed[0]?.policies).not.toBe(handed[1]?.policies);
	});

	test("a guarded check is denied while the set is not loaded or is stale", async () => {
		const time = clock();
		const state = memory();
		const guardrails = instance(state, { now: time.now, refreshMs: 1_000, maxStaleMs: 5_000 });
		const check = guardedCheck(guardrails);
		expect(check()).toMatchObject({ allowed: false, code: "GUARDRAIL_ERROR" });
		await guardrails.load();
		expect(check()).toMatchObject({ allowed: true, code: "ALLOWED" });
		time.advance(5_001);
		expect(check()).toMatchObject({ allowed: false, code: "GUARDRAIL_ERROR" });
	});

	test("a started instance keeps reading, reports each failed read once, and stops", async () => {
		const state = memory();
		let reads = 0;
		let failing = false;
		const errors: unknown[] = [];
		const guardrails = instance(
			{
				read: (key) => {
					reads++;
					return failing ? Promise.reject(new Error("down")) : state.read(key);
				},
			},
			{
				refreshMs: 100,
				onError: (error) => {
					errors.push(error);
					// What the handler throws is ignored.
					throw new Error("handler");
				},
			},
		);
		guardrails.start();
		// Starting again changes nothing.
		guardrails.start();
		await until(() => guardrails.active === null);
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		await until(() => guardrails.active?.number === 1);
		failing = true;
		const before = reads;
		await until(() => errors.length >= 2);
		guardrails.stop();
		await Bun.sleep(150);
		// Stopped: every failed read was reported exactly once, and no more are made.
		expect(errors).toHaveLength(reads - before);
		expect(String(errors[0])).toContain("down");
		const settled = reads;
		await Bun.sleep(250);
		expect(reads).toBe(settled);
		// Without a handler a failure is dropped.
		const quiet = instance({ read: () => Promise.reject(new Error("down")) }, { refreshMs: 100 });
		quiet.start();
		await Bun.sleep(50);
		quiet.stop();
		expect(() => quiet.current()).toThrow("Guardrails are not loaded");
	});

	test("stopping during a read schedules nothing, and starting again runs one loop", async () => {
		let reads = 0;
		let held = true;
		let answer: (() => void) | undefined;
		const guardrails = instance(
			{
				// While held, each read waits to be answered by the test.
				read: () => {
					reads++;
					if (!held) return Promise.resolve(undefined);
					return new Promise<undefined>((resolve) => {
						answer = () => resolve(undefined);
					});
				},
			},
			{ refreshMs: 100 },
		);
		guardrails.start();
		expect(reads).toBe(1);
		guardrails.stop();
		answer?.();
		await Bun.sleep(250);
		// The read that was in flight when it stopped is not followed by another.
		expect(reads).toBe(1);
		// Stopped and started again while one read is in flight.
		guardrails.start();
		expect(reads).toBe(2);
		guardrails.stop();
		guardrails.start();
		expect(reads).toBe(2);
		// From here reads answer at once, so two loops would each make their own: a loop's read is
		// over before the other's timer runs. One interval later there is exactly one more read.
		held = false;
		answer?.();
		await Bun.sleep(150);
		guardrails.stop();
		expect(reads).toBe(3);
		await Bun.sleep(250);
		expect(reads).toBe(3);
	});

	test("two successful reads as far apart as they can be leave no gap, at the smallest bound and by default", async () => {
		const time = clock();
		const state = memory();
		await state.write(GUARDRAILS_KEY, record(1, "a"));
		let during: (() => void) | undefined;
		const slow = {
			// Every read takes nearly the whole interval it is allowed.
			read: async (key: string) => {
				const value = await state.read(key);
				time.advance(99);
				during?.();
				return value;
			},
		};
		const smallest = instance(slow, { now: time.now, refreshMs: 100, maxStaleMs: 300 });
		await smallest.load();
		// The next read begins one interval after the first ended, and is checked as it ends.
		time.advance(100);
		let checked = 0;
		during = () => {
			checked++;
			expect(ids(smallest.current())).toEqual(["a"]);
		};
		await smallest.load();
		expect(checked).toBe(1);
		during = undefined;
		// The default keeps the same room when the interval is long: 15 minutes for 5.
		const long = instance(state, { now: time.now, refreshMs: 300_000 });
		await long.load();
		time.advance(900_000);
		expect(ids(long.current())).toEqual(["a"]);
		time.advance(1);
		expect(() => long.current()).toThrow("Guardrails are stale");
		// And a minute when it is short.
		const short = instance(state, { now: time.now });
		await short.load();
		time.advance(60_000);
		expect(ids(short.current())).toEqual(["a"]);
		time.advance(1);
		expect(() => short.current()).toThrow("Guardrails are stale");
	});

	test("options are checked once", () => {
		const state = memory();
		const make = (options: unknown) => () =>
			createConsoleGuardrails(options as ConsoleGuardrailsOptions<Guardrails>);
		expect(make(undefined)).toThrow("Invalid guardrails options");
		expect(make({ state })).toThrow("Invalid guardrails compiler");
		expect(make({ compile: createGuardrails })).toThrow("Invalid state");
		expect(make({ compile: createGuardrails, state: "store" })).toThrow("Invalid state");
		expect(make({ compile: createGuardrails, state: {} })).toThrow("Invalid state");
		expect(make({ compile: createGuardrails, state, onError: "log" })).toThrow(
			"Invalid guardrails error handler",
		);
		expect(make({ compile: createGuardrails, state, now: 1 })).toThrow("Invalid guardrails clock");
		for (const refreshMs of [99, 300_001, 1.5, "5000"])
			expect(make({ compile: createGuardrails, state, refreshMs })).toThrow(
				"Invalid guardrails refresh interval",
			);
		for (const maxStaleMs of [14_999, 86_400_001])
			expect(make({ compile: createGuardrails, state, refreshMs: 5_000, maxStaleMs })).toThrow(
				"Invalid guardrails staleness bound",
			);
		expect(
			make({ compile: createGuardrails, state, refreshMs: 5_000, maxStaleMs: 15_000 }),
		).not.toThrow();
		expect(guardrailsInternals(null)).toBeUndefined();
		expect(guardrailsInternals({})).toBeUndefined();
	});
});

let cloud: FakeCloud | undefined;
let connector: ConsoleConnector | undefined;
afterEach(async () => {
	await connector?.stop();
	await cloud?.stop();
	connector = undefined;
	cloud = undefined;
});

/** A connector with guardrails over one state object, connected to a fake console. */
async function open(
	overrides: Partial<ConsoleConnectorOptions> = {},
	before?: (connector: ConsoleConnector) => void,
) {
	const signing: SigningKeyPair = await generateSigningKeyPair();
	cloud = new FakeCloud().start({
		port: 0,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKey: signing,
	});
	const state = overrides.state ?? memory();
	const guardrails = (overrides.guardrails ?? instance(state)) as ConsoleGuardrails<Guardrails>;
	connector = createConsoleConnector({
		url: cloud.url,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys: [{ kid: signing.kid, publicKey: signing.publicKey }],
		sharing: { forTenant: () => ({}) as never },
		consolePrincipal: CONSOLE,
		isTenantEnabled: () => true,
		schema,
		state,
		guardrails,
		authorizeAdministration: () => true,
		random: () => 0.01,
		...overrides,
	});
	// Listeners go on before the first connection, so none of its events is missed.
	before?.(connector);
	await connector.start();
	const peer = cloud;
	const result = () => peer.nextFrame("command.result", 3000);
	return {
		cloud: peer,
		state,
		guardrails,
		result,
		activate: async (value: ReturnType<typeof params>) => {
			await peer.signAndSend("guardrails.activate", value);
			return result();
		},
	};
}
async function start(overrides: Partial<ConsoleConnectorOptions> = {}) {
	const opened = await open(overrides);
	return { ...opened, hello: await opened.cloud.nextFrame("hello", 3000) };
}
const refusal = (code: string, extra: Record<string, unknown> = {}) => ({
	ok: false,
	error: { code, ...extra },
});

describe("guardrails.activate", () => {
	test("is offered with a guardrails instance and an administration check, and reports no set", async () => {
		const s = await start();
		expect(s.hello.capabilities).toContain("guardrails");
		expect(s.hello.activeGuardrails).toBeNull();
	});

	test("is not offered without an administration check", async () => {
		const state = memory();
		const key = await generateSigningKeyPair();
		cloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: key,
		});
		connector = createConsoleConnector({
			url: cloud.url,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKeys: [{ kid: key.kid, publicKey: key.publicKey }],
			sharing: { forTenant: () => ({}) as never },
			consolePrincipal: CONSOLE,
			isTenantEnabled: () => true,
			schema,
			state,
			guardrails: instance(state),
			random: () => 0.01,
		});
		await connector.start();
		const hello = await cloud.nextFrame("hello", 3000);
		expect(hello.capabilities).not.toContain("guardrails");
		expect(hello).not.toHaveProperty("activeGuardrails");
		await cloud.signAndSend("guardrails.activate", params(1, "a"));
		expect(await cloud.nextFrame("command.result", 3000)).toMatchObject(
			refusal("UNSUPPORTED_COMMAND"),
		);
		expect(await state.read(GUARDRAILS_KEY)).toBeUndefined();
	});

	test("records the set, runs it in this process, and answers with what was asked", async () => {
		const s = await start();
		await s.guardrails.load();
		expect(ids(s.guardrails.current())).toEqual([]);
		const wanted = params(1, "a");
		expect(await s.activate(wanted)).toMatchObject({
			ok: true,
			result: { number: 1, hash: wanted.hash },
		});
		expect(await s.state.read(GUARDRAILS_KEY)).toBe(storedGuardrails(wanted));
		expect(s.guardrails.active).toEqual({ number: 1, hash: wanted.hash });
		expect(ids(s.guardrails.current())).toEqual(["a"]);
		// The next read finds the record this process already runs.
		await s.guardrails.load();
		expect(ids(s.guardrails.current())).toEqual(["a"]);
	});

	test("an activation is enforced by a guarded authorizer, and an empty set lifts it", async () => {
		const s = await start();
		await s.guardrails.load();
		const check = guardedCheck(s.guardrails);
		expect(check().code).toBe("ALLOWED");
		await s.activate(params(1, "a"));
		expect(check().code).toBe("BLOCKED");
		// Turning guardrails off is a numbered set like any other.
		const off = params(2);
		expect(await s.activate(off)).toMatchObject({ ok: true, result: { number: 2 } });
		expect(check().code).toBe("ALLOWED");
		expect(s.guardrails.active).toEqual({ number: 2, hash: off.hash });
	});

	test("a repeat confirms without another write, and a duplicate envelope is decided again", async () => {
		const state = memory();
		let writes = 0;
		const counted: ConnectorStateStore = {
			...state,
			compareAndSet: (key, expected, value) => {
				writes++;
				return state.compareAndSet(key, expected, value);
			},
		};
		const s = await start({ state: counted });
		const wanted = params(1, "a");
		const envelope = await s.cloud.signAndSend("guardrails.activate", wanted);
		expect(await s.result()).toMatchObject({ ok: true });
		expect(writes).toBe(1);
		expect(await s.activate(wanted)).toMatchObject({
			ok: true,
			result: { number: 1, hash: wanted.hash },
		});
		expect(writes).toBe(1);
		// The same envelope again is decided again, against the record as it is: confirmed while
		// its set is the recorded one, and stale once another process has moved the record on.
		s.cloud.resend(envelope.id);
		expect(await s.result()).toMatchObject({ ok: true, result: { number: 1 } });
		await state.write(GUARDRAILS_KEY, record(2, "b"));
		s.cloud.resend(envelope.id);
		expect(await s.result()).toMatchObject(refusal("STALE"));
		expect(writes).toBe(1);
	});

	test("a record written another way is still a repeat, and needs no write", async () => {
		const state = memory();
		let writes = 0;
		const readOnly: ConnectorStateStore = {
			...state,
			// Reads work; a write would fail.
			compareAndSet: async () => {
				writes++;
				throw new Error("read-only");
			},
		};
		let compiles = 0;
		const guardrails = createConsoleGuardrails({
			state: readOnly,
			compile: (value: unknown) => {
				compiles++;
				return createGuardrails(value);
			},
		});
		const wanted = params(3, "a");
		// The same record, indented by whoever repaired the store by hand.
		const indented = JSON.stringify(wanted, null, 2);
		await state.write(GUARDRAILS_KEY, indented);
		const s = await start({ state: readOnly, guardrails });
		expect(await s.activate(wanted)).toMatchObject({ ok: true, result: { number: 3 } });
		expect(writes).toBe(0);
		expect(await state.read(GUARDRAILS_KEY)).toBe(indented);
		expect(ids(s.guardrails.current())).toEqual(["a"]);
		// The process took the record as the store holds it: that very string is known to it, so
		// checking it again compiles nothing, while the canonical string would be compiled anew.
		const internals = guardrailsInternals(guardrails);
		const before = compiles;
		expect(internals?.verify(indented)).toEqual({ number: 3, hash: wanted.hash });
		expect(compiles).toBe(before);
		expect(internals?.verify(storedGuardrails(wanted))).toEqual({ number: 3, hash: wanted.hash });
		expect(compiles).toBe(before + 1);
	});

	test("a lower number, or the recorded number under another hash, answers STALE", async () => {
		const s = await start();
		expect(await s.activate(params(5, "a"))).toMatchObject({ ok: true });
		expect(await s.activate(params(4, "b"))).toMatchObject(refusal("STALE", { retryable: false }));
		expect(await s.activate(params(5, "b"))).toMatchObject(refusal("STALE", { retryable: false }));
		expect(await s.state.read(GUARDRAILS_KEY)).toBe(record(5, "a"));
		expect(ids(s.guardrails.current())).toEqual(["a"]);
		// A higher number replaces it.
		expect(await s.activate(params(6, "b"))).toMatchObject({ ok: true });
		expect(ids(s.guardrails.current())).toEqual(["b"]);
	});

	test("a store that went back does not take the process back with it", async () => {
		const s = await start();
		expect(await s.activate(params(5, "a"))).toMatchObject({ ok: true });
		// A restored database holds an older record than the set this process runs.
		await s.state.write(GUARDRAILS_KEY, record(2, "old"));
		expect(await s.activate(params(3, "b"))).toMatchObject(refusal("STALE"));
		expect(await s.activate(params(5, "b"))).toMatchObject(refusal("STALE"));
		expect(await s.state.read(GUARDRAILS_KEY)).toBe(record(2, "old"));
		expect(s.guardrails.active?.number).toBe(5);
		// The set this process runs, sent again, is written back; so is a newer one.
		expect(await s.activate(params(5, "a"))).toMatchObject({ ok: true });
		expect(await s.state.read(GUARDRAILS_KEY)).toBe(record(5, "a"));
		await s.guardrails.load();
		expect(ids(s.guardrails.current())).toEqual(["a"]);
	});

	test("a process that loads a newer set while the check is asked writes nothing", async () => {
		const state = memory();
		const guardrails = instance(state);
		const internals = guardrailsInternals(guardrails);
		let checks = 0;
		const s = await start({
			state,
			guardrails,
			authorizeAdministration: () => {
				// During the check right before the write, a read that began before the store went
				// back finishes: this process now runs set 5.
				if (++checks === 2)
					internals?.adopt(
						{ number: 5, hash: params(5, "new").hash },
						createGuardrails(document("new")),
						record(5, "new"),
						performance.now(),
					);
				return true;
			},
		});
		expect(await s.activate(params(3, "old"))).toMatchObject(refusal("STALE"));
		expect(await state.read(GUARDRAILS_KEY)).toBeUndefined();
		expect(s.guardrails.active?.number).toBe(5);
		expect(ids(s.guardrails.current())).toEqual(["new"]);
	});

	test("a process that moves on while its write is in flight says so", async () => {
		const state = memory();
		let overtake: (() => void) | undefined;
		const racing: ConnectorStateStore = {
			...state,
			compareAndSet: async (key, expected, value) => {
				const written = await state.compareAndSet(key, expected, value);
				overtake?.();
				return written;
			},
		};
		const guardrails = instance(racing);
		const internals = guardrailsInternals(guardrails);
		const s = await start({ state: racing, guardrails });
		overtake = () => {
			internals?.adopt(
				{ number: 5, hash: params(5, "new").hash },
				createGuardrails(document("new")),
				record(5, "new"),
				performance.now(),
			);
		};
		// The write happened; this process runs a newer set and does not claim to run this one.
		expect(await s.activate(params(3, "old"))).toMatchObject(
			refusal("STALE", { retryable: false, details: { code: "RUNNING_NEWER" } }),
		);
		expect(await state.read(GUARDRAILS_KEY)).toBe(record(3, "old"));
		expect(s.guardrails.active?.number).toBe(5);
		expect(ids(s.guardrails.current())).toEqual(["new"]);
	});

	test("a document that is not the one its hash names answers GUARDRAILS_INVALID", async () => {
		const s = await start();
		const wanted = params(1, "a");
		expect(await s.activate({ ...wanted, hash: params(1, "b").hash })).toMatchObject(
			refusal("GUARDRAILS_INVALID", { retryable: false, details: { code: "HASH_MISMATCH" } }),
		);
		expect(await s.state.read(GUARDRAILS_KEY)).toBeUndefined();
	});

	test("a set the application's compiler refuses answers GUARDRAILS_INVALID and records nothing", async () => {
		const state = memory();
		const guardrails = createConsoleGuardrails({
			state,
			compile: (value: unknown) => {
				const set = createGuardrails(value);
				if (set.set.policies.some((policy) => policy.id === "refused"))
					throw new Error("the document says: refused");
				return set;
			},
		});
		const s = await start({ state, guardrails });
		const answer = await s.activate(params(1, "refused"));
		expect(answer).toMatchObject(
			refusal("GUARDRAILS_INVALID", { retryable: false, details: { code: "NOT_RUNNABLE" } }),
		);
		// The compiler's own words are not passed on.
		expect(JSON.stringify(answer)).not.toContain("the document says");
		expect(await state.read(GUARDRAILS_KEY)).toBeUndefined();
	});

	test("a compiler that answers later is refused, and one that changes its document changes no record", async () => {
		const later = memory();
		const eventual = createConsoleGuardrails({
			state: later,
			compile: async () => Promise.reject(new Error("refused later")),
		});
		const first = await start({ state: later, guardrails: eventual });
		expect(await first.activate(params(1, "a"))).toMatchObject(
			refusal("GUARDRAILS_INVALID", { details: { code: "NOT_RUNNABLE" } }),
		);
		expect(await later.read(GUARDRAILS_KEY)).toBeUndefined();
		await connector?.stop();
		await cloud?.stop();
		const state = memory();
		const editing = createConsoleGuardrails({
			state,
			compile: (value: unknown) => {
				const set = createGuardrails(value);
				// An in-place edit of the document the compiler was handed.
				(value as { policies: unknown[] }).policies.length = 0;
				return set;
			},
		});
		const second = await start({ state, guardrails: editing });
		const wanted = params(1, "a", "b");
		expect(await second.activate(wanted)).toMatchObject({ ok: true });
		// The record is the signed document, and another process can run it.
		expect(await state.read(GUARDRAILS_KEY)).toBe(storedGuardrails(wanted));
		const worker = instance(state);
		await worker.load();
		expect(ids(worker.current())).toEqual(["a", "b"]);
	});

	test("the administration check is asked at the start and again before the write", async () => {
		const asked: string[] = [];
		let allow = [true, true];
		const s = await start({
			authorizeAdministration: (request) => {
				asked.push(request.operation);
				return allow.shift() ?? false;
			},
		});
		expect(await s.activate(params(1, "a"))).toMatchObject({ ok: true });
		expect(asked).toEqual(["guardrails.activate", "guardrails.activate"]);
		// Refused at the start.
		allow = [false];
		expect(await s.activate(params(2, "b"))).toMatchObject(
			refusal("UNSUPPORTED_COMMAND", { details: { reason: "NOT_AUTHORIZED" } }),
		);
		// Allowed at the start, withdrawn before the write: nothing is recorded.
		allow = [true, false];
		expect(await s.activate(params(3, "c"))).toMatchObject(
			refusal("UNSUPPORTED_COMMAND", { details: { reason: "NOT_AUTHORIZED" } }),
		);
		expect(await s.state.read(GUARDRAILS_KEY)).toBe(record(1, "a"));
		expect(ids(s.guardrails.current())).toEqual(["a"]);
	});

	test("a command past its signed expiry by the time of the write records nothing", async () => {
		let offset = 0;
		let calls = 0;
		const s = await start({
			clock: () => new Date(Date.now() + offset),
			authorizeAdministration: () => {
				// The second check takes longer than the command's whole signed window.
				if (++calls === 2) offset = 200_000;
				return true;
			},
		});
		expect(await s.activate(params(1, "a"))).toMatchObject(refusal("COMMAND_EXPIRED"));
		expect(await s.state.read(GUARDRAILS_KEY)).toBeUndefined();
	});

	test("another process that records a newer set first wins: BUSY, then STALE", async () => {
		const state = memory();
		let racing = false;
		const shared: ConnectorStateStore = {
			...state,
			// Another process records set 2 between this command's read and its write.
			read: async (key) => {
				const value = await state.read(key);
				if (racing && key === GUARDRAILS_KEY) {
					racing = false;
					await state.write(GUARDRAILS_KEY, record(2, "theirs"));
				}
				return value;
			},
		};
		const s = await start({ state: shared });
		racing = true;
		expect(await s.activate(params(1, "ours"))).toMatchObject(refusal("BUSY", { retryable: true }));
		expect(await state.read(GUARDRAILS_KEY)).toBe(record(2, "theirs"));
		expect(s.guardrails.active).toBeUndefined();
		expect(await s.activate(params(1, "ours"))).toMatchObject(refusal("STALE"));
		expect(await state.read(GUARDRAILS_KEY)).toBe(record(2, "theirs"));
	});

	test("an unknown write answers INTERNAL, retryable, and a retry settles it", async () => {
		const state = memory();
		let mode: "throw" | "lost-answer" = "throw";
		const flaky: ConnectorStateStore = {
			...state,
			compareAndSet: async (key, expected, value) => {
				if (mode === "throw") throw new Error("connection reset");
				await state.compareAndSet(key, expected, value);
				throw new Error("connection reset");
			},
		};
		const s = await start({ state: flaky });
		const wanted = params(1, "a");
		const unknown = await s.activate(wanted);
		expect(unknown).toMatchObject(
			refusal("INTERNAL", { retryable: true, message: "Guardrails write outcome unknown" }),
		);
		expect(JSON.stringify(unknown)).not.toContain("connection reset");
		expect(s.guardrails.active).toBeUndefined();
		// The write happened, and its answer was lost: the retry finds the record and confirms it.
		mode = "lost-answer";
		expect(await s.activate(wanted)).toMatchObject(refusal("INTERNAL", { retryable: true }));
		expect(await state.read(GUARDRAILS_KEY)).toBe(storedGuardrails(wanted));
		mode = "throw";
		expect(await s.activate(wanted)).toMatchObject({ ok: true, result: { number: 1 } });
		expect(ids(s.guardrails.current())).toEqual(["a"]);
	});

	test("a store that cannot be read asks for a retry, and nothing is written", async () => {
		const state = memory();
		let failure: Error | undefined;
		const down: ConnectorStateStore = {
			...state,
			read: (key) =>
				failure && key === GUARDRAILS_KEY ? Promise.reject(failure) : state.read(key),
		};
		const s = await start({ state: down });
		failure = new Error("connection reset");
		expect(await s.activate(params(1, "a"))).toMatchObject(
			refusal("INTERNAL", { retryable: true }),
		);
		// A statement that lost a database race is busy, not broken.
		failure = Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
		expect(await s.activate(params(1, "a"))).toMatchObject(refusal("BUSY", { retryable: true }));
		failure = undefined;
		expect(await state.read(GUARDRAILS_KEY)).toBeUndefined();
		expect(await s.activate(params(1, "a"))).toMatchObject({ ok: true });
	});

	test("an activation dates this process's set from before its write", async () => {
		const time = clock();
		const state = memory();
		const slow: ConnectorStateStore = {
			...state,
			// The store takes longer to answer the write than a set stays good.
			compareAndSet: async (key, expected, value) => {
				const written = await state.compareAndSet(key, expected, value);
				time.advance(6_000);
				return written;
			},
		};
		const guardrails = instance(slow, { now: time.now, refreshMs: 1_000, maxStaleMs: 5_000 });
		const s = await start({ state: slow, guardrails });
		expect(await s.activate(params(1, "a"))).toMatchObject({ ok: true });
		expect(s.guardrails.active?.number).toBe(1);
		expect(() => s.guardrails.current()).toThrow("Guardrails are stale");
		await s.guardrails.load();
		expect(ids(s.guardrails.current())).toEqual(["a"]);
	});

	test("the recorded set is reported after a restart and run by every process on the store", async () => {
		const state = memory();
		const first = await start({ state });
		const wanted = params(7, "a");
		expect(await first.activate(wanted)).toMatchObject({ ok: true });
		await connector?.stop();
		await cloud?.stop();
		const second = await start({ state });
		expect(second.hello.activeGuardrails).toEqual({ number: 7, hash: wanted.hash });
		// The restarted process runs it once it has read the store.
		expect(() => second.guardrails.current()).toThrow("Guardrails are not loaded");
		await second.guardrails.load();
		expect(ids(second.guardrails.current())).toEqual(["a"]);
		// A process with no console connection reads the same record.
		const worker = instance(state);
		await worker.load();
		expect(worker.active).toEqual({ number: 7, hash: wanted.hash });
		expect(ids(worker.current())).toEqual(["a"]);
	});

	test("a record this process cannot run is not reported: no hello until the record is repaired", async () => {
		const wanted = params(3, "a");
		for (const raw of [
			"{",
			JSON.stringify({ ...wanted, document: document("other") }),
			storedGuardrails({
				number: 3,
				hash: guardrailsHash({ policies: 1 }),
				document: { policies: 1 },
			}),
		]) {
			const state = memory();
			await state.write(GUARDRAILS_KEY, raw);
			const closed: number[] = [];
			const s = await open({ state }, (made) =>
				made.events.on("disconnected", (event) => closed.push(event.code)),
			);
			// The connector closes the connection it could not say hello on, and will retry.
			await until(() => closed.length > 0);
			expect(closed[0]).toBe(4503);
			// Repaired in the store with another set, so the hello that arrives is not one a failed
			// connection could have sent for the damaged record.
			const repaired = params(4, "b");
			await state.write(GUARDRAILS_KEY, storedGuardrails(repaired));
			const hello = await s.cloud.nextFrame("hello", 3000);
			expect(hello.activeGuardrails).toEqual({ number: 4, hash: repaired.hash });
			await connector?.stop();
			await cloud?.stop();
		}
	});

	test("a record that is not one refuses activation until the store is repaired", async () => {
		const s = await start();
		await s.state.write(GUARDRAILS_KEY, "{");
		expect(await s.activate(params(1, "a"))).toMatchObject(
			refusal("INTERNAL", { retryable: false, message: "Command failed" }),
		);
		expect(await s.state.read(GUARDRAILS_KEY)).toBe("{");
	});

	test("a record whose document was damaged is repaired by sending its set again", async () => {
		const state = memory();
		const s = await start({ state });
		const wanted = params(4, "a");
		expect(await s.activate(wanted)).toMatchObject({ ok: true });
		const [policy] = wanted.document.policies;
		for (const damaged of [
			// Another document under the same number and hash.
			document("other"),
			// A document that cannot even be hashed: its text holds half a surrogate pair.
			{ ...wanted.document, policies: [{ ...policy, name: "deploy \ud800" }] },
		]) {
			const raw = JSON.stringify({ ...wanted, document: damaged });
			await state.write(GUARDRAILS_KEY, raw);
			expect(await state.read(GUARDRAILS_KEY)).toBe(raw);
			expect(await s.activate(wanted)).toMatchObject({ ok: true, result: { number: 4 } });
			expect(await state.read(GUARDRAILS_KEY)).toBe(storedGuardrails(wanted));
		}
	});

	test("the connector refuses a guardrails value it did not make, or one that reads another store", async () => {
		const key = await generateSigningKeyPair();
		const options = (guardrails: unknown): ConsoleConnectorOptions => ({
			url: "ws://127.0.0.1:1/v1/connector",
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKeys: [{ kid: key.kid, publicKey: key.publicKey }],
			sharing: { forTenant: () => ({}) as never },
			consolePrincipal: CONSOLE,
			isTenantEnabled: () => true,
			schema,
			state: memory(),
			guardrails: guardrails as ConsoleGuardrails<unknown>,
		});
		expect(() =>
			createConsoleConnector(options({ current: () => createGuardrails(document()) })),
		).toThrow("Invalid guardrails");
		// Another store, even one of the same environment, is not the connector's.
		expect(() => createConsoleConnector(options(instance(memory())))).toThrow(
			"Guardrails read another state store",
		);
	});
});

describe("the SQL state store", () => {
	test("a value that is not text is an error, not an absent key", async () => {
		const harness = await openHarness();
		try {
			const state = createSqlConnectorStateStore({
				executor: harness.executor,
				dialect: "sqlite",
				environmentId: ENVIRONMENT,
			});
			expect(await state.read(GUARDRAILS_KEY)).toBeUndefined();
			// SQLite keeps a BLOB in a TEXT column, as a restore or an import can leave one.
			await harness.executor.query(
				"INSERT INTO rolebook_connector_state (environment_id, state_key, state_value) VALUES (?, ?, x'7b7d')",
				[ENVIRONMENT, GUARDRAILS_KEY],
			);
			await expect(state.read(GUARDRAILS_KEY)).rejects.toThrow("Invalid stored state");
			// So a process starting cold does not run the empty set over a record it cannot read.
			const guardrails = instance(state);
			await expect(guardrails.load()).rejects.toThrow("Invalid stored state");
			expect(() => guardrails.current()).toThrow("Guardrails are not loaded");
		} finally {
			await harness.dispose();
		}
	});
});
