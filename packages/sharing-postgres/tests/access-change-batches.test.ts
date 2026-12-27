/** How a drained page is split into queue inserts, including sizes no valid event reaches. */
import { describe, expect, test } from "bun:test";
import { queueBatches } from "../src/access-change-delivery.js";

const CAP = 262_144;

function entry(eventId: string, bytes = 100) {
	return { eventId, resourceId: "r", action: "member.granted" as const, payload: "{}", bytes };
}
const ids = (batches: ReturnType<typeof queueBatches>) =>
	batches.map((batch) => batch.map((item) => item.eventId));

describe("queue batches", () => {
	test("an empty page has no batch", () => {
		expect(queueBatches([])).toEqual([]);
	});

	test("a batch holds at most 64 rows, in source order", () => {
		const entries = Array.from({ length: 130 }, (_, index) => entry(`e${index}`));
		const batches = queueBatches(entries);
		expect(batches.map((batch) => batch.length)).toEqual([64, 64, 2]);
		expect(batches.flat()).toEqual(entries);
	});

	test("the first of a repeated event ID is kept, across batches too", () => {
		const first = entry("e0", 1);
		const others = Array.from({ length: 70 }, (_, index) => entry(`e${index + 1}`));
		const batches = queueBatches([first, first, ...others, entry("e0", 2), entry("e5", 2)]);
		expect(batches.map((batch) => batch.length)).toEqual([64, 7]);
		expect(batches.flat()).toEqual([first, ...others]);
	});

	test("a batch fills to exactly the byte bound and no further", () => {
		expect(ids(queueBatches([entry("a", CAP - 1), entry("b", 1), entry("c", 1)]))).toEqual([
			["a", "b"],
			["c"],
		]);
	});

	test("an entry over the byte bound is a batch of its own", () => {
		expect(ids(queueBatches([entry("a"), entry("big", CAP + 1), entry("b"), entry("c")]))).toEqual([
			["a"],
			["big"],
			["b", "c"],
		]);
		expect(ids(queueBatches([entry("big", CAP * 2)]))).toEqual([["big"]]);
	});
});
