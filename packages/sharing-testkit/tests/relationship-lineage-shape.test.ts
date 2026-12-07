import { expect, test } from "bun:test";
import { checkLineage } from "../prototypes/relationship-acceptance/lineage-shape.js";

const group = (id: string) => ({ type: "team", id });

test("the independent lineage checker refuses reachable cycles and ignores unreachable ones", () => {
	const a = group("a"),
		b = group("b"),
		other = group("other");
	const links = [
		{ child: a, parent: b },
		{ child: b, parent: a },
	];
	expect(checkLineage([a], links)).toEqual({ ok: false, reason: "cycle" });
	expect(checkLineage([a], [{ child: a, parent: a }])).toEqual({ ok: false, reason: "cycle" });
	expect(checkLineage([other], links)).toEqual({ ok: true, principals: [other] });
});

test("a diamond deduplicates principals without hiding its longest lineage", () => {
	const a = group("a"),
		b = group("b"),
		c = group("c"),
		d = group("d");
	const links = [
		{ child: a, parent: b },
		{ child: a, parent: c },
		{ child: b, parent: d },
		{ child: c, parent: d },
	];
	expect(checkLineage([a, c], links)).toEqual({ ok: true, principals: [a, b, c, d] });
	expect(checkLineage([c, a], [...links].reverse())).toEqual(checkLineage([a, c], links));
});

test("the principal cap counts the union of direct groups, with no truncation", () => {
	const groups = Array.from({ length: 65 }, (_, index) => group(String(index).padStart(2, "0")));
	expect(checkLineage(groups.slice(0, 64), [])).toEqual({
		ok: true,
		principals: groups.slice(0, 64),
	});
	expect(checkLineage(groups, [])).toEqual({ ok: false, reason: "principal_cap" });
});
