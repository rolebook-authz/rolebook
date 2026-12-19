// Private wider-suite probes. Only wider-parity.test.ts imports this module.
// Expected values come from hand-written rows and Rolebook Core, never from SQL
// or the production row decoders.
import {
	type AuthorizationDecision,
	type BindInput,
	createAuthorizer,
	PolicyError,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import {
	compareAuthorizedList,
	type QueryFinding,
	type QueryFindingCode,
} from "@rolebook/query-testkit";
import { ListError } from "../src/index.js";

export type FindingCode =
	| "POINT"
	| "POINT_MISSING"
	| "PROJECTION"
	| "SELECT"
	| "AGGREGATE"
	| "FALSE_SUCCESS"
	| "WRONG_FAILURE"
	| "UNEXPECTED_FAILURE";
export type Scenario = "point" | "list" | "projection" | "select" | "aggregate";
export interface Finding {
	readonly scenario: Scenario;
	readonly code: FindingCode | QueryFindingCode;
	readonly operation?: string;
	readonly key?: string;
}
/** A refusal that is not a finding. It still fails a required run unless expected. */
export interface Refusal {
	readonly scenario: Scenario;
	readonly operation: string;
	readonly code: string;
}
export interface Outcome {
	readonly findings: readonly Finding[];
	readonly refusals: readonly Refusal[];
}

export interface Row {
	readonly tenant: "a" | "b";
	readonly doc: number;
	readonly status: "open" | "shut";
	readonly amount: number | null;
}

export const context = Object.freeze({
	tenant: "a",
	actor: Object.freeze({ type: "user", id: "u" }),
	session: "s",
});
export const permission = "document:read";
export const PAGE = 25;
export const cursorKey = () => new Uint8Array(32).fill(0x11);

export const policy: RolebookPolicy = {
	resources: { document: { actions: ["read"] } },
	roles: {
		reader: {
			scope: "document",
			rules: [
				{
					effect: "deny",
					permission,
					where: { fact: "resource.status", operator: "equals", value: "shut" },
				},
				{
					effect: "allow",
					permission,
					where: { fact: "resource.status", operator: "equals", value: "open" },
				},
			],
		},
	},
};

export function binding(rows: readonly Row[]): BindInput {
	const subject = { ...context.actor };
	return {
		subject,
		assignments: tenantA(rows).map((row) => ({
			subject,
			role: "reader",
			scope: { resource: { type: "document", id: String(row.doc) }, appliesTo: "self" as const },
		})),
	};
}

export interface Authority {
	readonly policy: RolebookPolicy;
	readonly binding: BindInput;
}
export function authority(rows: readonly Row[]): Authority {
	return { policy, binding: binding(rows) };
}

export const hand: readonly Row[] = Object.freeze([
	{ tenant: "a", doc: 1, status: "open", amount: 10 },
	{ tenant: "a", doc: 2, status: "shut", amount: 5 },
	{ tenant: "a", doc: 3, status: "open", amount: null },
	{ tenant: "a", doc: 4, status: "open", amount: 7 },
	{ tenant: "b", doc: 100, status: "open", amount: 100 },
]);
export const deniedOnly: readonly Row[] = Object.freeze([
	{ tenant: "a", doc: 1, status: "shut", amount: 4 },
	{ tenant: "a", doc: 2, status: "shut", amount: 6 },
	{ tenant: "b", doc: 100, status: "open", amount: 100 },
]);
export const oneMatch: readonly Row[] = Object.freeze([
	{ tenant: "a", doc: 1, status: "open", amount: 3 },
	{ tenant: "a", doc: 2, status: "shut", amount: 9 },
	{ tenant: "b", doc: 100, status: "open", amount: 100 },
]);

export function tenantA(rows: readonly Row[]): Row[] {
	return rows.filter((row) => row.tenant === "a").sort((x, y) => x.doc - y.doc);
}

export function xorshift32(seed: number): () => number {
	let x = seed >>> 0;
	return () => {
		x ^= (x << 13) >>> 0;
		x ^= x >>> 17;
		x ^= (x << 5) >>> 0;
		return x >>> 0;
	};
}

export function generate(seed: number): Row[] {
	const next = xorshift32(seed);
	const n = 4 + (next() % 9);
	const rows: Row[] = [];
	for (let doc = 1; doc <= n; doc++) {
		const status = next() % 2 === 0 ? "open" : "shut";
		const draw = next();
		rows.push({ tenant: "a", doc, status, amount: draw % 2 === 0 ? null : draw % 21 });
	}
	rows[0] = { tenant: "a", doc: 1, status: "open", amount: 1 };
	rows[1] = { tenant: "a", doc: 2, status: "shut", amount: 2 };
	rows.push({ tenant: "b", doc: 100, status: "open", amount: 100 });
	return rows;
}

export type Label = { readonly label: string | null; readonly amount: string | null };
export type Global = {
	readonly n: bigint;
	readonly total: string | null;
	readonly low: string | null;
	readonly high: string | null;
};
export type Grouped = {
	readonly label: string | null;
	readonly n: bigint;
	readonly total: string | null;
};
export type Expected =
	| {
			readonly ok: true;
			readonly keys: readonly string[];
			readonly count: bigint;
			readonly decisions: ReadonlyMap<string, AuthorizationDecision>;
			readonly rows: readonly Label[];
			readonly global: Global;
			readonly grouped: readonly Grouped[];
	  }
	| { readonly ok: false; readonly code: "AUTHORITY_INVALID" };

/** The independently constructed resource for one fixture row. */
export function resource(row: Pick<Row, "doc" | "status">) {
	return trustedResource({ type: "document", id: String(row.doc) }, [], { status: row.status });
}

function sum(values: readonly number[]): string | null {
	return values.length === 0 ? null : String(values.reduce((a, b) => a + b, 0));
}

/** Expected results from the hand rows and Core's public check only. */
export function expectFixture(rows: readonly Row[], auth: Authority = authority(rows)): Expected {
	let bound: ReturnType<ReturnType<typeof createAuthorizer>["bind"]>;
	try {
		bound = createAuthorizer(auth.policy).bind(auth.binding);
		if (bound.allowedScopes({ permission, scopeType: "document" }).kind === "invalid")
			return { ok: false, code: "AUTHORITY_INVALID" };
	} catch (error) {
		if (error instanceof PolicyError) return { ok: false, code: "AUTHORITY_INVALID" };
		throw error;
	}
	const decisions = new Map<string, AuthorizationDecision>();
	const allowed: Row[] = [];
	for (const row of tenantA(rows)) {
		const decision = bound.check({ permission, resource: resource(row) });
		decisions.set(String(row.doc), decision);
		if (decision.code === "ALLOWED") allowed.push(row);
	}
	const amounts = allowed.flatMap((row) => (row.amount === null ? [] : [row.amount]));
	const labels = [...new Set(allowed.map((row) => row.status))].sort();
	return {
		ok: true,
		keys: allowed.map((row) => String(row.doc)),
		count: BigInt(allowed.length),
		decisions,
		rows: allowed.map((row) => ({
			label: row.status,
			amount: row.amount === null ? null : String(row.amount),
		})),
		global: {
			n: BigInt(allowed.length),
			total: sum(amounts),
			low: amounts.length ? String(Math.min(...amounts)) : null,
			high: amounts.length ? String(Math.max(...amounts)) : null,
		},
		grouped: labels.map((label) => {
			const group = allowed.filter((row) => row.status === label);
			return {
				label,
				n: BigInt(group.length),
				total: sum(group.flatMap((row) => (row.amount === null ? [] : [row.amount]))),
			};
		}),
	};
}

export const projection = { label: "root.status", amount: "root.amount" } as const;
export const metrics = {
	n: "count",
	total: "sum:root.amount",
	low: "min:root.amount",
	high: "max:root.amount",
} as const;
export const groupedShape = {
	group: ["root.status"],
	project: { label: "root.status", n: "count", total: "sum:root.amount" },
} as const;

type Method = (...args: never[]) => unknown;
export type Kind = "checked" | "database";
export interface Probes {
	readonly kind: Kind;
	readonly receiver: object;
	readonly page: Method;
	readonly count: Method;
	readonly pageWithTotal: Method;
	readonly checkKey: Method;
	readonly projectPage?: Method;
	readonly select?: Method;
	readonly aggregate?: Method;
}

export class WiderError extends Error {
	constructor(readonly code: "MISSING_METHOD") {
		super(code);
	}
}

/** Look up each method once. Checked probes omit select and aggregate, database probes omit projectPage. */
export function probes(executor: object, kind: Kind): Probes {
	const members = [
		"page",
		"count",
		"pageWithTotal",
		"checkKey",
		...(kind === "checked" ? ["projectPage"] : ["select", "aggregate"]),
	];
	const found: Record<string, Method> = {};
	for (const member of members) {
		const method: unknown = (executor as Record<string, unknown>)[member];
		if (typeof method !== "function") throw new WiderError("MISSING_METHOD");
		found[member] = method as Method;
	}
	return { kind, receiver: executor, ...found } as unknown as Probes;
}

export function thrownCode(error: unknown): string | undefined {
	return error instanceof ListError ? error.code : undefined;
}

async function call(probe: Probes, method: Method, args: unknown[]) {
	return (await Reflect.apply(method, probe.receiver, args)) as unknown;
}

function equal(a: unknown, b: unknown) {
	return Bun.deepEquals(a, b, true);
}

interface Recorder {
	findings: Finding[];
	refusals: Refusal[];
}

/**
 * Await one call. On an expected failure require exactly that code. On expected
 * success return the value, or record the failure and return undefined.
 */
async function attempt(
	probe: Probes,
	method: Method,
	args: unknown[],
	expected: Expected,
	scenario: Scenario,
	operation: string,
	out: Recorder,
): Promise<{ value: unknown } | undefined> {
	let value: unknown;
	try {
		value = await call(probe, method, args);
	} catch (error) {
		const code = thrownCode(error);
		if (!expected.ok) {
			if (code !== expected.code) out.findings.push({ scenario, operation, code: "WRONG_FAILURE" });
		} else if (code === "PLAN_UNSUPPORTED") out.refusals.push({ scenario, operation, code });
		else out.findings.push({ scenario, operation, code: "UNEXPECTED_FAILURE" });
		return undefined;
	}
	if (!expected.ok) {
		out.findings.push({ scenario, operation, code: "FALSE_SUCCESS" });
		return undefined;
	}
	return { value };
}

function listOracle(rows: readonly Row[], auth: Authority) {
	const byKey = new Map(tenantA(rows).map((row) => [String(row.doc), row]));
	return {
		async authority() {
			return { policy: auth.policy, binding: auth.binding, permission };
		},
		async keys() {
			return [...byKey.keys()];
		},
		async load(key: string) {
			const row = byKey.get(key);
			if (!row) throw Error(`no fixture row ${key}`);
			return resource(row);
		},
	};
}

async function list(
	probe: Probes,
	rows: readonly Row[],
	auth: Authority,
	size: number,
	out: Recorder,
) {
	const failed = new Set<string>();
	const wrap =
		(operation: string, method: Method, input: (size: number, after: string | null) => unknown[]) =>
		async (size: number, after: string | null) => {
			try {
				return await call(probe, method, input(size, after));
			} catch (error) {
				if (thrownCode(error) === "PLAN_UNSUPPORTED") failed.add(operation);
				throw error;
			}
		};
	const request = (size: number, after: string | null) => [
		{ context, size, ...(after === null ? {} : { after }) },
	];
	const report = await compareAuthorizedList({
		oracle: listOracle(rows, auth),
		size,
		maxPages: 100,
		candidate: {
			page: wrap("page", probe.page, request) as never,
			count: wrap("count", probe.count, () => [{ context }]) as never,
			pageWithTotal: wrap("pageWithTotal", probe.pageWithTotal, request) as never,
		},
	});
	for (const operation of failed)
		out.refusals.push({ scenario: "list", operation, code: "PLAN_UNSUPPORTED" });
	for (const finding of report.findings as readonly QueryFinding[]) {
		if (finding.code === "UNEXPECTED_FAILURE" && failed.has(finding.operation)) continue;
		out.findings.push({ scenario: "list", ...finding });
	}
}

async function point(probe: Probes, rows: readonly Row[], expected: Expected, out: Recorder) {
	const keys = [...tenantA(rows).map((row) => String(row.doc)), "0", "100"];
	for (const key of keys) {
		const result = await attempt(
			probe,
			probe.checkKey,
			[context, key],
			expected,
			"point",
			key,
			out,
		);
		if (!result || !expected.ok) continue;
		const want = expected.decisions.get(key) ?? null;
		const got = result.value as AuthorizationDecision | null;
		if (want !== null && got === null)
			out.findings.push({ scenario: "point", code: "POINT_MISSING", key });
		else if (!equal(got, want)) out.findings.push({ scenario: "point", code: "POINT", key });
	}
}

/** Follow a projected or selected traversal from no cursor to its terminal null cursor. */
async function rowsOf(
	probe: Probes,
	scenario: "projection" | "select",
	size: number,
	expected: Expected,
	out: Recorder,
) {
	const code = scenario === "projection" ? "PROJECTION" : "SELECT";
	const collected: unknown[] = [];
	const seen = new Set<string | null>([null]);
	let after: string | null = null;
	for (let pages = 0; pages < 100; pages++) {
		const args: unknown[] =
			scenario === "projection"
				? [{ context, size, ...(after === null ? {} : { after }) }, projection]
				: [{ context }, { project: projection, limit: size, ...(after === null ? {} : { after }) }];
		const method = (scenario === "projection" ? probe.projectPage : probe.select) as Method;
		const result = await attempt(probe, method, args, expected, scenario, scenario, out);
		if (!result) return;
		const page = result.value as { rows?: unknown; state?: unknown; cursor?: unknown };
		if (!Array.isArray(page?.rows) || page.rows.length > size) {
			out.findings.push({ scenario, code });
			return;
		}
		collected.push(...page.rows);
		if (page.state === "end" && page.cursor === null) {
			if (expected.ok && !equal(collected, expected.rows)) out.findings.push({ scenario, code });
			return;
		}
		const states = scenario === "projection" ? ["more", "incomplete"] : ["more"];
		if (
			!states.includes(page.state as string) ||
			typeof page.cursor !== "string" ||
			page.cursor.trim() === ""
		) {
			out.findings.push({ scenario, code });
			return;
		}
		if (seen.has(page.cursor)) {
			out.findings.push({ scenario, code });
			return;
		}
		seen.add(page.cursor);
		after = page.cursor;
	}
	// A matching prefix cannot certify a traversal that never reached the end.
	out.findings.push({ scenario, code });
}

async function aggregates(probe: Probes, expected: Expected, out: Recorder) {
	const method = probe.aggregate as Method;
	for (const [operation, shape, want] of [
		["global", { group: [], project: metrics }, expected.ok ? [expected.global] : []],
		["grouped", groupedShape, expected.ok ? expected.grouped : []],
	] as const) {
		const result = await attempt(
			probe,
			method,
			[{ context }, shape],
			expected,
			"aggregate",
			operation,
			out,
		);
		if (!result) continue;
		const value = result.value as Record<string, unknown>;
		if (!equal(value, { rows: want, state: "end" }) || Object.hasOwn(value, "cursor"))
			out.findings.push({ scenario: "aggregate", operation, code: "AGGREGATE" });
	}
}

/** Compare every probe of one executor with the independent expectation for one stable fixture. */
export async function compareWider(
	probe: Probes,
	rows: readonly Row[],
	options: { readonly sizes?: readonly number[]; readonly authority?: Authority } = {},
): Promise<Outcome> {
	const auth = options.authority ?? authority(rows);
	const expected = expectFixture(rows, auth);
	const out: Recorder = { findings: [], refusals: [] };
	for (const size of options.sizes ?? [PAGE, 2]) await list(probe, rows, auth, size, out);
	await point(probe, rows, expected, out);
	for (const size of options.sizes ?? [PAGE, 2]) {
		if (probe.projectPage) await rowsOf(probe, "projection", size, expected, out);
		if (probe.select) await rowsOf(probe, "select", size, expected, out);
	}
	if (probe.aggregate) await aggregates(probe, expected, out);
	return { findings: out.findings, refusals: out.refusals };
}

export interface Shrunk {
	readonly rows: readonly Row[];
	readonly attempts: number;
	readonly bounded: boolean;
}

/**
 * Delete tenant a rows from the high index while the finding remains. Retain a
 * row whose removal loses it. One pass, at most 32 compares, tenant b kept.
 */
export async function shrink(
	rows: readonly Row[],
	remains: (rows: readonly Row[]) => Promise<boolean>,
	deadline = Number.POSITIVE_INFINITY,
	now: () => number = Date.now,
): Promise<Shrunk> {
	let current = [...rows];
	let attempts = 0;
	const order = tenantA(rows).reverse();
	for (const row of order) {
		if (attempts === 32) break;
		if (now() >= deadline) return { rows: current, attempts, bounded: true };
		const candidate = current.filter((r) => r !== row);
		attempts++;
		if (await remains(candidate)) current = candidate;
		if (now() >= deadline) return { rows: current, attempts, bounded: true };
	}
	return { rows: current, attempts, bounded: false };
}

export function describeRows(rows: readonly Row[]) {
	return rows.map(({ doc, status, amount }) => ({ doc, status, amount }));
}
