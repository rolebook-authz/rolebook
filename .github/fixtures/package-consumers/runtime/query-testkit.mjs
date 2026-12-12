import { definePolicy, trustedResource } from "@rolebook/core";
import { compareAuthorizedList } from "@rolebook/query-testkit";

// The packed query testkit on Node: no Bun test runtime and no database driver. The consumer
// supplies its own Core policy, an independent reference oracle and a hand-written list, then
// checks a passing comparison and a list that leaks a denied row.
const policy = definePolicy({
	version: "runtime-1",
	resources: {
		board: { actions: ["read"] },
		card: { parent: "board", actions: ["read"] },
	},
	roles: {
		viewer: { scope: "board", rules: [{ effect: "allow", permission: "card:read" }] },
		hidden: { scope: "card", rules: [{ effect: "deny", permission: "card:read" }] },
	},
});

const subject = { type: "user", id: "ada" };
const binding = {
	subject,
	assignments: [
		{
			subject,
			role: "viewer",
			scope: { resource: { type: "board", id: "b1" }, appliesTo: "descendants" },
		},
		{ subject, role: "hidden", scope: { resource: { type: "card", id: "c2" }, appliesTo: "self" } },
	],
};
const rows = [
	{ id: "c1", board: "b1" },
	{ id: "c2", board: "b1" },
	{ id: "c3", board: "b2" },
	{ id: "c4", board: "b1" },
];
const resourceOf = (row) =>
	trustedResource({ type: "card", id: row.id }, [{ type: "board", id: row.board }]);

const oracle = {
	async authority() {
		return { policy, binding, permission: "card:read" };
	},
	async keys() {
		return rows.map((row) => row.id);
	},
	async load(key) {
		const row = rows.find((item) => item.id === key);
		if (!row) throw new Error(`no card ${key}`);
		return resourceOf(row);
	},
};

function listOf(keys) {
	const slice = (size, after) => {
		const start = after === null ? 0 : Number(after) + 1;
		const page = keys.slice(start, start + size);
		const next = start + page.length;
		return next >= keys.length
			? { keys: page, state: "end", cursor: null }
			: { keys: page, state: "more", cursor: String(next - 1) };
	};
	return {
		async page(size, after) {
			return slice(size, after);
		},
		async count() {
			return BigInt(keys.length);
		},
		async pageWithTotal(size, after) {
			return { page: slice(size, after), total: BigInt(keys.length) };
		},
	};
}

// The passing list is written from its own literals, never derived from the oracle's rows,
// mapping, policy or binding: card c1 and c4 on board b1 are readable, c2 is hidden and c3 is on
// another board.
const passingKeys = ["c1", "c4"];

const passing = await compareAuthorizedList({
	oracle,
	candidate: listOf(passingKeys),
	size: 1,
	maxPages: 10,
});
if (!passing.passed || passing.findings.length !== 0 || !Object.isFrozen(passing)) {
	throw new Error(`expected a passing frozen report, got ${JSON.stringify(passing)}`);
}

const leaking = await compareAuthorizedList({
	oracle,
	candidate: listOf(["c1", "c2", "c4"]),
	size: 2,
	maxPages: 10,
});
const codes = leaking.findings.map(
	(finding) => `${finding.operation}:${finding.code}:${finding.key ?? ""}`,
);
const expected = [
	"page:UNEXPECTED_KEY:c2",
	"count:TOTAL:",
	"pageWithTotal:UNEXPECTED_KEY:c2",
	"pageWithTotal:TOTAL:",
	// The reference [c1, c4] ends within the first page of two, so a page tagged `more` is
	// malformed whatever keys it holds.
	"pageWithTotal:PAGE_SHAPE:",
];
if (leaking.passed || JSON.stringify(codes) !== JSON.stringify(expected)) {
	throw new Error(`expected the leaked card to be reported, got ${JSON.stringify(codes)}`);
}
