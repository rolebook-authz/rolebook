/**
 * Compares every decision of a projected Casbin policy with the pinned Casbin, on Node or Bun:
 *
 *   bun run build && bun run build:packages
 *   (cd verification/comparison/casbin && bun ci)
 *   node verification/comparison/casbin-projection/verify.mjs
 *
 * It reads the built packages and the harness next to it, and writes nothing. It prints a digest of
 * each build it loaded, so a stale one shows. Each part below runs in a thread of its own, and the
 * long ones in several.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { check, trustedResource } from "../../../dist/index.js";
import { planCasbinImport } from "../../../packages/migrate/dist/casbin/index.js";
import { diffImportPlans, rollbackOfImportPlan } from "../../../packages/migrate/dist/index.js";
import { verifyPins } from "../casbin/lib/pins.mjs";

const pins = verifyPins();
// Imported only now, so no Casbin code runs before its files are verified.
const { createEnforcer } = await import("../casbin/lib/casbin.mjs");

const FIXTURES = new URL("../casbin/fixtures/", import.meta.url);
const fixture = (name) => readFileSync(new URL(name, FIXTURES), "utf8");
/** The two spellings of the matcher the profile accepts. */
const MODELS = ["guide-order", "equality-first"].map((name) => fixture(`domain.${name}.conf`));
const [MODEL] = MODELS;
const TYPES = { importId: "casbin", resourceType: "report", domainType: "tenant" };

const project = (policy, model = MODEL) => planCasbinImport({ model, policy, ...TYPES });
const quote = (value) => (value.includes(",") ? `"${value}"` : value);
const csv = (rows) => rows.map((row) => row.map(quote).join(", ")).join("\n");

const totals = new Map();
const count = (family, kind, amount = 1) => {
	const entry = totals.get(family) ?? { policies: 0, tuples: 0, allowed: 0, denied: 0, refused: 0 };
	entry[kind] += amount;
	totals.set(family, entry);
};
const mismatches = [];

/**
 * Rolebook's decision for one tuple, bound to the tenant's assignments or to every tenant's. Core
 * refuses a resource whose ID is over 128 units, so no request for it can be made: that is a denial.
 */
function decide(plan, assignments, [user, domain, object, action]) {
	const id = JSON.stringify([domain, object]);
	const load = () =>
		trustedResource({ type: plan.resourceType, id }, [{ type: plan.domainType, id: domain }]);
	if (id.length > 128) {
		assert.throws(load);
		return { allowed: false, code: "NO_RESOURCE" };
	}
	return check(plan.policy, {
		subject: { type: "user", id: user },
		assignments,
		permission: `${plan.resourceType}:${action}`,
		resource: load(),
	});
}

function* product([first, ...rest]) {
	if (first === undefined) yield [];
	else for (const value of first) for (const tail of product(rest)) yield [value, ...tail];
}

/** Every value of each position in the rows, with one the rows do not have. */
function tuplesOf(rows) {
	const values = [["user:absent"], ["absent"], ["absent"], ["absent"]].map((list) => new Set(list));
	for (const [type, subject, second, third, action] of rows) {
		if (type === "g") {
			if (subject.startsWith("user:")) values[0].add(subject);
			values[1].add(third);
		} else
			for (const [index, value] of [second, third, action].entries()) values[index + 1].add(value);
	}
	return [...product(values)];
}

/** Compares one plan with enforcers that hold the same policy, on every tuple. */
async function compare(family, plan, enforcers, tuples) {
	const byTenant = new Map(plan.tenants.map((tenant) => [tenant.domain, tenant.plan.assignments]));
	const ofUser = (records, user) =>
		records.map(({ assignment }) => assignment).filter(({ subject }) => subject.id === user);
	const everywhere = plan.tenants.flatMap((tenant) => tenant.plan.assignments);
	for (const tuple of tuples) {
		const [user, domain] = tuple;
		const decision = decide(plan, ofUser(byTenant.get(domain) ?? [], user), tuple);
		const all = ofUser(everywhere, user);
		// One binding holds at most 256 assignments, so a larger union has no decision to compare.
		const isolated = all.length > 256 || decide(plan, all, tuple).allowed === decision.allowed;
		for (const enforcer of enforcers) {
			const [allowed, row] = enforcer.enforceExSync(...tuple);
			const [allowedEx, rowEx] = await enforcer.enforceEx(...tuple);
			const agrees =
				isolated &&
				decision.allowed === allowed &&
				decision.allowed === enforcer.enforceSync(...tuple) &&
				decision.allowed === (await enforcer.enforce(...tuple)) &&
				decision.allowed === allowedEx &&
				row.join("\n") === rowEx.join("\n") &&
				// Casbin's deciding row is a deny exactly when Rolebook reports an explicit deny.
				(decision.code === "EXPLICIT_DENY") === (row[4] === "deny");
			if (!agrees)
				mismatches.push({ family, tuple, rolebook: decision.code, casbin: allowed, row });
		}
		count(family, "tuples");
		count(family, decision.allowed ? "allowed" : "denied");
	}
}

/** Projects the rows and compares every tuple. Both models must give the same plan. */
async function accept(family, rows, tuples = tuplesOf(rows)) {
	const policy = csv(rows);
	const results = MODELS.map((model) => project(policy, model));
	for (const result of results) assert.ok(result.ok, `${family}: ${JSON.stringify(result)}`);
	const [{ plan }, other] = results;
	assert.deepEqual(other.plan.tenants, plan.tenants);
	const domains = new Set(rows.map((row) => (row[0] === "g" ? row[3] : row[2])));
	assert.deepEqual(new Set(plan.tenants.map(({ domain }) => domain)), domains);
	const enforcers = await Promise.all(MODELS.map((model) => createEnforcer(model, policy)));
	await compare(family, plan, enforcers, tuples);
	count(family, "policies");
	return { plan, enforcers };
}

/** Requires a refusal with these codes, and no plan data or value of the policy in it. */
function refuse(family, policy, codes, model = MODEL, secrets = []) {
	const result = project(policy, model);
	assert.equal(result.ok, false, `${family} was planned`);
	assert.deepEqual(Object.keys(result).sort(), ["issues", "ok", "report", "truncated"]);
	assert.deepEqual([...new Set(result.issues.map(({ code }) => code))], codes, family);
	const text = JSON.stringify(result);
	for (const value of ["user:", "role:", "assignments", "tenants", ...secrets])
		assert.ok(!text.replaceAll(JSON.stringify(result.report.findings), "").includes(`"${value}`));
	for (const value of secrets) assert.ok(!text.includes(value), `${family} repeats a value`);
	count(family, "refused");
}

const p = (role, domain, object, action, effect = "allow") => [
	"p",
	`role:${role}`,
	domain,
	object,
	action,
	effect,
];
const g = (member, role, domain) => [
	"g",
	member.includes(":") ? member : `role:${member}`,
	`role:${role}`,
	domain,
];

async function curated() {
	// The migration guide, with its revocation and rollback.
	const GUIDE = [
		p("reader", "north", "report-7", "read"),
		p("editor", "north", "report-7", "edit"),
		p("hold", "north", "report-7", "edit", "deny"),
		p("editor", "south", "report-7", "edit"),
		g("editor", "reader", "north"),
		g("user:ana", "editor", "north"),
		g("user:ana", "editor", "south"),
		g("user:ben", "editor", "north"),
		g("user:ben", "hold", "north"),
	];
	const guideTuples = [
		...product([
			["user:ana", "user:ben", "user:absent"],
			["north", "south", "absent"],
			["report-7", "report-8"],
			["read", "edit", "absent"],
		]),
	];
	const guide = await accept("guide", GUIDE, guideTuples);
	assert.equal(project(fixture("domain.csv")).ok, true);
	for (const [family, removed] of [
		["revoked membership", ["user:ben", "role:editor", "north"]],
		["lifted hold", ["user:ben", "role:hold", "north"]],
		["revoked inheritance", ["role:editor", "role:reader", "north"]],
		["emptied domain", ["user:ana", "role:editor", "south"]],
	]) {
		const rows = GUIDE.filter((row) => row.slice(1).join() !== removed.join());
		assert.equal(rows.length, GUIDE.length - 1);
		const enforcers = await Promise.all(MODELS.map((model) => createEnforcer(model, csv(GUIDE))));
		for (const enforcer of enforcers) {
			enforcer.enableAutoSave(false);
			assert.equal(await enforcer.removeGroupingPolicy(...removed), true);
		}
		const { plan } = project(csv(rows));
		await compare(family, plan, enforcers, guideTuples);
		// Applying the difference to the earlier assignments gives the same decisions.
		const applied = guide.plan.tenants.map((before) => {
			const after = plan.tenants.find(({ domain }) => domain === before.domain);
			const { create, remove } = diffImportPlans(before.plan, after.plan);
			const gone = new Set(remove.map(({ recordId }) => recordId));
			const kept = before.plan.assignments.filter(({ recordId }) => !gone.has(recordId));
			return { ...before, plan: { ...after.plan, assignments: [...kept, ...create] } };
		});
		await compare(`${family}, as a diff`, { ...plan, tenants: applied }, enforcers, guideTuples);
		count(family, "policies");
	}
	const left = guide.plan.tenants.flatMap(({ plan }) => {
		const gone = new Set(rollbackOfImportPlan(plan).remove.map(({ recordId }) => recordId));
		return plan.assignments.filter(({ recordId }) => !gone.has(recordId));
	});
	assert.deepEqual(left, []);

	await accept("domain-varying inheritance", [
		...["north", "south", "west"].flatMap((domain) =>
			["base", "audit", "lead"].map((role) => p(role, domain, "report-1", role)),
		),
		p("audit", "west", "report-1", "base", "deny"),
		g("lead", "base", "north"),
		g("lead", "audit", "south"),
		g("lead", "base", "west"),
		g("base", "audit", "west"),
		...["north", "south", "west"].map((domain) => g("user:ana", "lead", domain)),
		g("user:ben", "base", "north"),
	]);
	await accept("diamond", [
		p("base", "north", "report-1", "read"),
		p("left", "north", "report-1", "edit"),
		p("right", "north", "report-1", "audit"),
		p("right", "north", "report-1", "read"),
		p("top", "north", "report-1", "publish"),
		p("blocked", "north", "report-1", "read", "deny"),
		g("left", "base", "north"),
		g("right", "base", "north"),
		g("top", "left", "north"),
		g("top", "right", "north"),
		g("user:eve", "top", "north"),
		g("user:fay", "left", "north"),
		g("user:gus", "top", "north"),
		g("user:gus", "blocked", "north"),
	]);
	await accept("same object id in two tenants", [
		p("reader", "north", "1", "read"),
		p("reader", "south", "1", "read", "deny"),
		p("writer", "south", "1", "edit"),
		g("user:ana", "reader", "north"),
		g("user:ana", "reader", "south"),
		g("user:ana", "writer", "south"),
		g("user:ben", "writer", "south"),
	]);
	await accept("holds and deny-only", [
		p("editor", "north", "r", "edit"),
		p("hold", "north", "r", "edit", "deny"),
		p("hold", "north", "other", "edit", "deny"),
		p("unlinked", "north", "r", "purge"),
		p("unlinked", "north", "r", "edit", "deny"),
		g("user:allowed", "editor", "north"),
		g("user:held", "editor", "north"),
		g("user:held", "hold", "north"),
		g("user:denied", "hold", "north"),
		g("user:nothing", "undefined", "north"),
	]);
	await accept("empty domains", [
		p("reader", "north", "r", "read"),
		p("reader", "only-p", "r", "read"),
		g("user:ana", "reader", "north"),
		g("user:ana", "reader", "only-g"),
		g("role:reader", "other", "only-roles"),
	]);

	/** A user, then `depth` roles in a chain, each with a row of its own. */
	const chain = (depth) =>
		[...Array(depth).keys()].flatMap((index) => [
			p(`r${index + 1}`, "north", `report-${index + 1}`, "read"),
			g(index === 0 ? "user:ana" : `r${index}`, `r${index + 1}`, "north"),
		]);
	for (let depth = 1; depth <= 10; depth += 1) await accept("role chains of 1 to 10", chain(depth));
	refuse("role chain of 11", csv(chain(11)), ["NOT_RECOGNIZED"]);
	// A longer way to a role that is also near does not change whether Casbin finds it.
	await accept("role chains of 1 to 10", [...chain(10), g("user:ana", "r10", "north")]);
}

async function specialCharacters() {
	const SPECIAL = [
		"a",
		"a,b",
		"b",
		"[a]",
		"[",
		"]",
		"a\\",
		"a\\\\",
		"\\",
		"\\u0061",
		"é",
		"e\u0301",
	];
	SPECIAL.push(
		"😀",
		"𝒳,[😀]\\",
		"'a'",
		"f(x)",
		"a b",
		"a\tb",
		"null",
		"__proto__",
		"constructor",
		"0",
	);
	// Every special value is a domain, an object in it, and a grant that only one pair has.
	const pairs = [...product([SPECIAL, SPECIAL])];
	assert.equal(new Set(pairs.map((pair) => JSON.stringify(pair))).size, pairs.length);
	const rows = pairs
		.filter((_, index) => index % 3 !== 0)
		.map(([domain, object], index) => p("r", domain, object, "read", index % 5 ? "allow" : "deny"));
	await accept("special characters", [...rows, ...SPECIAL.map((name) => g("user:ana", "r", name))]);
	await accept("special characters", [
		p("r", "a,b", "c", "read"),
		p("r", "a", "b,c", "edit"),
		g("user:a,b", "r", "a,b"),
		g("user:a", "r", "a"),
	]);
}

/** The rows the count limits are about: actions, actions of both effects, and objects of one user. */
const link = g("user:ana", "r", "north");
const hold = [p("held", "north", "o0", "read", "deny"), g("user:ana", "held", "north")];
const actions = (length, effect) =>
	[...Array(length).keys()].map((index) => p("r", "north", "o", `a${index}`, effect));
const both = (length) => [
	...actions(length, "allow"),
	...actions(length, "deny").map(([type, , ...rest]) => [type, "role:held", ...rest]),
];
const objects = (length) =>
	[...Array(length).keys()].map((index) => p("r", "north", `o${index}`, "read"));

async function limits() {
	// Each length limit exactly, in UTF-16 code units.
	const user = `user:${"u".repeat(121)}📄`;
	const object = `${"x".repeat(114)}📄`;
	const long = "d".repeat(128);
	await accept(
		"length limits",
		[
			p("r", "north", object, "read"),
			p("r", "north", "near", "a".repeat(122)),
			p("r", "north", "near", "b".repeat(123), "deny"),
			g(user, "r", "north"),
			g(user, "r", long),
		],
		[
			...product([
				[user, "user:absent"],
				["north", long, "other"],
				[object, "near"],
				["read", "a".repeat(122), "b".repeat(123)],
			]),
		],
	);
	// The longest domain that can still have an object: the two encoded together are 128 units.
	const widest = "w".repeat(120);
	assert.equal(JSON.stringify([widest, "o"]).length, 128);
	await accept("length limits", [
		p("r", widest, "o", "read"),
		p("r", widest, "o", "edit", "deny"),
		g(user, "r", widest),
	]);
	const base = [p("r", "north", "o", "read"), link];
	const one = (rows, codes) =>
		refuse("past a limit", csv(rows), codes, MODEL, ["zq7", "xxxx", "d".repeat(20)]);
	one([...base, g(`${user}x`, "r", "north")], ["ID_TOO_LONG"]);
	one([...base, g("user:ana", "r", `${long}d`)], ["ID_TOO_LONG"]);
	one([...base, p("r", "north", `${object}x`, "read")], ["ENCODED_ID_TOO_LONG"]);
	one([p("r", "north", "o", "a".repeat(123)), link], ["UNSUPPORTED_ACTION_NAME"]);
	for (const action of ["zq7 read", "7zq7", "zq7/x", "é", "constructor", "prototype", "__proto__"])
		one([p("r", "north", "o", action), link], ["UNSUPPORTED_ACTION_NAME"]);
	// Every domain repeats the policy, so many domains with long action names are too much text.
	one(
		[
			...[...Array(127).keys()].map((index) => p("r", "north", "o", `a${index}`.padEnd(122, "x"))),
			...[...Array(9_872).keys()].map((index) => g("r", "other", `zq7-${index}`)),
		],
		["PLAN_TOO_LARGE"],
	);
	one([...actions(129, "allow"), link], ["TOO_MANY_ACTIONS", "TOO_MANY_ROLES"]);
	one([...both(65), link], ["TOO_MANY_ROLES"]);
	one([...objects(256), link, ...hold], ["ASSIGNMENT_LIMIT"]);
}

/** Policies exactly at the count limits. */
const AT_COUNT_LIMITS = [
	[...actions(128, "allow"), link],
	[...both(64), link, g("user:ana", "held", "north")],
	[...objects(255), link, ...hold],
	// The limit is for one domain, so the same user can have as many in another.
	[
		...objects(256),
		...objects(256).map(([type, role, , ...rest]) => [type, role, "south", ...rest]),
		link,
		g("user:ana", "r", "south"),
	],
];

async function countLimits(shard) {
	await accept("count limits", AT_COUNT_LIMITS[shard]);
}

async function smallPolicies(shard, shards) {
	// Every policy over a small universe: each p row absent, allow or deny, each membership absent or
	// not, and in each domain no inheritance, a from b, or b from a. So the two domains can also inherit
	// in opposite directions. Both directions in one domain are a cycle, which is refused.
	const family = "every small policy";
	const cells = [
		...product([
			["a", "b"],
			["n", "s"],
		]),
	];
	const links = ["n", "s"].flatMap((domain) => [
		[undefined, g("user:u", "a", domain)],
		[undefined, g("user:u", "b", domain)],
		[undefined, g("a", "b", domain), g("b", "a", domain)],
	]);
	const tuples = [
		...product([
			["user:u", "user:v"],
			["n", "s", "t"],
			["o", "q"],
			["x", "y"],
		]),
	];
	let index = 0;
	for (const effects of product(cells.map(() => [undefined, "allow", "deny"]))) {
		if (index++ % shards !== shard) continue;
		const grants = cells.flatMap(([role, domain], cell) =>
			effects[cell] === undefined ? [] : [p(role, domain, "o", "x", effects[cell])],
		);
		for (const chosen of product(links)) {
			const rows = [...grants, ...chosen.filter((link) => link !== undefined)];
			if (grants.length > 0) await accept(family, rows, tuples);
			else refuse(family, csv(rows), ["NOT_RECOGNIZED", "NO_POLICY_ROWS"]);
		}
	}
}

async function seededPolicies(shard, shards) {
	// Larger policies from a fixed seed. Links go from a lower role to a higher one, so none is a cycle.
	let state = 0x9e3779b9;
	const random = (limit) => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return Math.floor((state / 2 ** 32) * limit);
	};
	const names = (prefix, length) => [...Array(length).keys()].map((index) => `${prefix}${index}`);
	const [users, domains, objects] = [names("user:u", 3), names("d", 3), names("o", 3)];
	for (let round = 0; round < 500; round += 1) {
		const rows = new Map();
		const add = (key, row) => rows.has(key) || rows.set(key, row);
		add("p0d0o0read", p("r0", "d0", "o0", "read"));
		for (let index = 0; index < 14; index += 1) {
			const [role, domain, object] = [random(6), random(3), random(3)];
			const action = ["read", "edit"][random(2)];
			const effect = random(4) === 0 ? "deny" : "allow";
			add(
				`p${role}d${domain}o${object}${action}`,
				p(`r${role}`, domains[domain], objects[object], action, effect),
			);
		}
		for (let index = 0; index < 14; index += 1) {
			const domain = domains[random(3)];
			const from = random(6);
			if (random(2) === 0) {
				const user = users[random(3)];
				add(`${user}${from}${domain}`, g(user, `r${from}`, domain));
			} else if (from < 5) {
				const to = from + 1 + random(5 - from);
				add(`g${from}-${to}${domain}`, g(`r${from}`, `r${to}`, domain));
			}
		}
		// Every thread draws all the policies, so each one is the same however many threads there are.
		if (round % shards !== shard) continue;
		// The order of the rows never matters, so half of the policies list them backwards.
		const list = [...rows.values()];
		await accept("seeded policies", round % 2 ? list : list.reverse());
	}
}

function refusals() {
	// Everything outside the profile is refused without any plan data.
	const LINKED = csv([p("r", "north", "o", "read"), g("user:ana", "r", "north")]);
	for (const [name, policy] of [
		["a direct grant to a user", `${LINKED}\np, user:zq7, north, o, read, allow`],
		["a user used as a role", `${LINKED}\ng, user:zq7, user:ana, north`],
		["an identity without a prefix", `${LINKED}\ng, zq7, role:r, north`],
		["a role cycle", `${LINKED}\ng, role:r, role:zq7, north\ng, role:zq7, role:r, north`],
		["a repeated row", `${LINKED}\n${LINKED}`],
		["contradicting rows", `${LINKED}\np, role:r, north, o, read, deny`],
		["an unknown effect", `${LINKED}\np, role:r, north, zq7, read, maybe`],
		["a quote in a value", `${LINKED}\np, role:r, north, "zq7""x", read, allow`],
		["a short row", `${LINKED}\np, role:zq7`],
		["an unpaired surrogate", `${LINKED}\n# \ud800`],
	])
		refuse(`refused: ${name}`, policy, ["NOT_RECOGNIZED"], MODEL, ["zq7"]);
	refuse("refused: no p rows", "g, user:ana, role:r, north", ["NOT_RECOGNIZED", "NO_POLICY_ROWS"]);
	const names = readdirSync(FIXTURES);
	const policies = names.filter((name) => name.endsWith(".csv"));
	for (const name of names.filter((file) => file.endsWith(".conf") && !file.startsWith("domain.")))
		for (const policy of policies) {
			const result = project(fixture(policy), fixture(name));
			assert.ok(!result.ok && !("plan" in result) && result.issues[0].code === "NOT_RECOGNIZED");
			count("refused: every other fixture model", "refused");
		}
}

const PARTS = {
	curated,
	specialCharacters,
	limits,
	countLimits,
	smallPolicies,
	seededPolicies,
	refusals,
};
/** The threads of the long parts. What they compare together does not depend on the core count. */
const cores = availableParallelism();
const SHARDS = {
	countLimits: AT_COUNT_LIMITS.length,
	smallPolicies: Math.min(8, cores),
	seededPolicies: Math.min(3, cores),
};

/** Runs one shard of a part in a thread, and rejects when it throws or ends without an answer. */
const inThread = (task) =>
	new Promise((resolve, reject) => {
		const worker = new Worker(new URL(import.meta.url), { workerData: task });
		worker.once("message", resolve);
		worker.once("error", reject);
		worker.once("exit", (code) =>
			reject(new Error(`${task.part} ended with ${code} and no result`)),
		);
	});

const sha256 = (...chunks) => {
	const hash = createHash("sha256");
	for (const chunk of chunks) hash.update(chunk);
	return hash.digest("hex");
};

/** The digest of a loaded entry, and one of every module of its build, as the entry only re-exports. */
function buildDigests(root, entry) {
	const folder = new URL(`../../../${root}/`, import.meta.url);
	const modules = readdirSync(folder, { recursive: true })
		.map((name) => name.replaceAll("\\", "/"))
		.filter((name) => name.endsWith(".js"))
		.sort();
	const all = modules.flatMap((name) => [`${name}\n`, sha256(readFileSync(new URL(name, folder)))]);
	return [
		`sha256 ${sha256(readFileSync(new URL(entry, folder)))}  ${root}/${entry}`,
		`sha256 ${sha256(...all)}  ${root}, all ${modules.length} modules`,
	];
}

if (!isMainThread) {
	const { part, shard, shards } = workerData;
	await PARTS[part](shard, shards);
	parentPort.postMessage({ totals, mismatches });
} else {
	const tasks = Object.keys(PARTS).flatMap((part) => {
		const shards = SHARDS[part] ?? 1;
		return [...Array(shards).keys()].map((shard) => ({ part, shard, shards }));
	});
	for (const result of await Promise.all(tasks.map(inThread))) {
		for (const [family, entry] of result.totals)
			for (const [kind, amount] of Object.entries(entry)) count(family, kind, amount);
		mismatches.push(...result.mismatches);
	}
	const sum = (kind) => [...totals.values()].reduce((total, entry) => total + entry[kind], 0);
	const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
	for (const line of buildDigests("dist", "index.js")) console.log(line);
	for (const line of buildDigests("packages/migrate/dist", "casbin/index.js")) console.log(line);
	console.log(`casbin ${pins.packages.casbin.version}, ${runtime}`);
	console.table(Object.fromEntries(totals));
	console.log(
		`${sum("policies")} policies, ${sum("tuples")} tuples (${sum("allowed")} allowed, ${sum("denied")} denied), ${sum("refused")} refusals without plan data, ${mismatches.length} mismatches`,
	);
	if (mismatches.length > 0) {
		console.error(mismatches.slice(0, 10));
		process.exitCode = 1;
	}
}
