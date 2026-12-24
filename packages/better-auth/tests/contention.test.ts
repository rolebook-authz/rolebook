import { describe, expect, test } from "bun:test";
import { contended, outOfTime, sessionTimedOut } from "../src/contention.js";
import { TenantTurns, turnsOf } from "../src/membership-turns.js";

const coded = (code: unknown, cause?: unknown) =>
	Object.assign(new Error("failed"), { code, cause });

/** `error` as the cause of `depth` wrappers. */
function nested(error: unknown, depth: number): unknown {
	let current = error;
	for (let i = 0; i < depth; i++) current = new Error("wrapped", { cause: current });
	return current;
}

describe("what a failed transaction reports", () => {
	test("PostgreSQL contention is found on the error or up to eight causes deep", () => {
		for (const code of ["40001", "40P01"]) {
			expect(contended("postgres", coded(code))).toBe(true);
			expect(contended("postgres", nested(coded(code), 8))).toBe(true);
			expect(contended("postgres", nested(coded(code), 9))).toBe(false);
		}
		const cyclic = new Error("cyclic");
		cyclic.cause = cyclic;
		for (const other of [undefined, null, "40001", coded("23505"), cyclic])
			expect(contended("postgres", other)).toBe(false);
	});

	test("SQLite contention is a busy result code, by name or number", () => {
		for (const error of [
			coded("SQLITE_BUSY"),
			coded("SQLITE_BUSY_SNAPSHOT"),
			coded(5),
			{ errno: 261 },
		])
			expect(contended("sqlite", error)).toBe(true);
		for (const error of [undefined, null, coded("SQLITE_LOCKED"), coded("40001"), { errno: 6 }, {}])
			expect(contended("sqlite", error)).toBe(false);
	});

	test("a server timeout is out of time only once the budget is spent", () => {
		for (const code of ["57014", "55P03", "25P04"]) {
			expect(outOfTime(coded(code), 0)).toBe(true);
			expect(outOfTime(nested(coded(code), 2), -5)).toBe(true);
			expect(outOfTime(coded(code), 1_000)).toBe(false);
			expect(sessionTimedOut(coded(code))).toBe(code === "25P04");
		}
		// Sharing refuses early when a pause would outlast the budget.
		expect(outOfTime(coded("MUTATION_DEADLINE_EXCEEDED"), 400)).toBe(true);
		expect(outOfTime(coded("23505"), 0)).toBe(false);
	});

	test("a COMMIT whose outcome is unknown is neither", () => {
		for (const code of ["40001", "57014", "55P03", "25P04", "MUTATION_DEADLINE_EXCEEDED"]) {
			const unknown = coded("COMMIT_OUTCOME_UNKNOWN", coded(code));
			expect(contended("postgres", unknown)).toBe(false);
			expect(outOfTime(unknown, 0)).toBe(false);
			expect(sessionTimedOut(unknown)).toBe(false);
		}
	});

	test("an error that throws when it is read is neither, and the probe does not throw", () => {
		const unreadable = () => {
			throw new Error("unreadable");
		};
		const code = Object.defineProperty(new Error("code"), "code", { get: unreadable });
		const cause = Object.defineProperty(new Error("cause"), "cause", { get: unreadable });
		const proxy = new Proxy({}, { get: unreadable });
		for (const bad of [code, cause, proxy])
			for (const error of [bad, new Error("wrapped", { cause: bad })]) {
				expect(contended("postgres", error)).toBe(false);
				expect(contended("sqlite", error)).toBe(false);
				expect(sessionTimedOut(error)).toBe(false);
				expect(outOfTime(error, 0)).toBe(false);
				expect(outOfTime(error, 1_000)).toBe(false);
			}
	});
});

describe("tenant turns", () => {
	const budget = () => 5_000;

	test("one tenant runs in order, one at a time; other tenants do not wait", async () => {
		const turns = new TenantTurns();
		const log: string[] = [];
		let open = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const first = turns.run("a", budget, async () => {
			log.push("a1 in");
			await gate;
			log.push("a1 out");
		});
		const second = turns.run("a", budget, async () => {
			log.push("a2");
			throw new Error("a2 failed");
		});
		const failed = second.catch((error: Error) => error.message);
		const third = turns.run("a", budget, async () => log.push("a3"));
		await turns.run("b", budget, async () => log.push("b"));
		expect(log).toEqual(["a1 in", "b"]);
		expect(turns.size).toBe(1);
		open();
		await Promise.all([first, third]);
		expect(await failed).toBe("a2 failed");
		expect(log).toEqual(["a1 in", "b", "a1 out", "a2", "a3"]);
		expect(turns.size).toBe(0);
	});

	test("a budget that ends in the queue refuses busy, and the queue moves on without it", async () => {
		const turns = new TenantTurns();
		let open = () => {};
		const head = turns.run(
			"a",
			budget,
			() =>
				new Promise<void>((resolve) => {
					open = resolve;
				}),
		);
		let ran = false;
		const late = turns.run(
			"a",
			() => 20,
			async () => {
				ran = true;
			},
		);
		const last = turns.run("a", budget, async () => "last");
		expect(await late.catch((error: unknown) => error)).toMatchObject({ reason: "busy" });
		open();
		await head;
		expect(await last).toBe("last");
		expect(ran).toBe(false);
		expect(turns.size).toBe(0);
	});

	/** Work that settles only when told to. */
	function held() {
		let settle = (_value: string) => {};
		const work = new Promise<string>((resolve) => {
			settle = resolve;
		});
		return { work: () => work, settle: (value: string) => settle(value) };
	}

	test("a holder that never settles hands its turn over once, after its budget and the grace", async () => {
		const turns = new TenantTurns(20);
		const log: string[] = [];
		const [one, two] = [held(), held()];
		const started = performance.now();
		const first = turns.run("a", () => 30, one.work);
		let entered = () => {};
		const secondIn = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const second = turns.run("a", budget, () => {
			log.push("2 in");
			entered();
			return two.work();
		});
		const third = turns.run("a", budget, async () => {
			log.push("3 in");
			return "third";
		});
		await secondIn;
		// Timers count whole milliseconds, so one can fire just under its delay on this clock.
		expect(performance.now() - started).toBeGreaterThanOrEqual(48);
		// The first holder still gets its own answer, and its late end changes nothing for the others.
		one.settle("first");
		expect(await first).toBe("first");
		await Bun.sleep(10);
		expect(log).toEqual(["2 in"]);
		expect(turns.size).toBe(1);
		two.settle("second");
		expect(await Promise.all([second, third])).toEqual(["second", "third"]);
		expect(log).toEqual(["2 in", "3 in"]);
		expect(turns.size).toBe(0);
	});

	test("a holder that never settles leaves no entry, and its late end spares a later holder's", async () => {
		const turns = new TenantTurns(20);
		const [one, two] = [held(), held()];
		const first = turns.run("a", () => 10, one.work);
		expect(turns.size).toBe(1);
		await Bun.sleep(100);
		expect(turns.size).toBe(0);
		const second = turns.run("a", budget, two.work);
		one.settle("first");
		expect(await first).toBe("first");
		expect(turns.size).toBe(1);
		two.settle("second");
		expect(await second).toBe("second");
		expect(turns.size).toBe(0);
	});

	test("ten thousand idle tenants leave no entry, and each pool has its own turns", async () => {
		const pool = {};
		const turns = turnsOf(pool);
		expect(turnsOf(pool)).toBe(turns);
		expect(turnsOf({})).not.toBe(turns);
		await Promise.all(
			Array.from({ length: 10_000 }, (_, i) => turns.run(`tenant-${i}`, budget, async () => i)),
		);
		expect(turns.size).toBe(0);
	});
});
