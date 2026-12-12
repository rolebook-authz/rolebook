/**
 * Candidate lists under test. These are written independently of `reference.ts` (which they never
 * import): their own row tables, their own code-point ordering, their own resource mapping and an
 * in-memory checked scan with a per-call budget, standing in for an application's hand-written
 * list endpoint.
 */
import {
	type BindInput,
	createAuthorizer,
	type RolebookPolicy,
	type TrustedResource,
	trustedResource,
} from "@rolebook/core";
import type { QueryCandidate, QueryPage } from "../src/index.js";

/** Code-point order, which equals UTF-8 byte order. */
export function codePointCompare(left: string, right: string): number {
	const a = Array.from(left, (char) => char.codePointAt(0) ?? 0);
	const b = Array.from(right, (char) => char.codePointAt(0) ?? 0);
	for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
		const delta = (a[index] ?? 0) - (b[index] ?? 0);
		if (delta !== 0) return delta < 0 ? -1 : 1;
	}
	return a.length - b.length;
}

interface ListSource<Row> {
	readonly rows: readonly Row[];
	readonly key: (row: Row) => string;
	readonly order: (left: Row, right: Row) => number;
	readonly resource: (row: Row) => TrustedResource;
	readonly policy: RolebookPolicy;
	readonly binding: BindInput;
	readonly permission: string;
	/** Rows a single `page` call may examine before it returns an incomplete page. */
	readonly budget: number;
}

function decode(prefix: string, cursor: string | null): number {
	if (cursor === null) return 0;
	if (!cursor.startsWith(prefix)) throw Object.assign(new Error("bad cursor"), { code: "CURSOR" });
	return Number(cursor.slice(prefix.length)) + 1;
}

/**
 * A checked list: `page` scans rows in order up to its budget and checks each with Core, so it can
 * return short incomplete pages; `count` and `pageWithTotal` compute the exact authorized set.
 */
export function checkedList<Row>(source: ListSource<Row>): QueryCandidate {
	const bound = createAuthorizer(source.policy).bind(source.binding);
	const ordered = source.rows.slice().sort(source.order);
	const allowed = (row: Row) =>
		bound.check({ permission: source.permission, resource: source.resource(row) }).allowed;
	const exact = () => ordered.filter(allowed).map(source.key);
	return {
		async page(size, after) {
			let index = decode("row:", after);
			const keys: string[] = [];
			let scanned = 0;
			while (index < ordered.length && keys.length < size && scanned < source.budget) {
				const row = ordered[index] as Row;
				if (allowed(row)) keys.push(source.key(row));
				index += 1;
				scanned += 1;
			}
			if (index >= ordered.length) return { keys, state: "end", cursor: null };
			const cursor = `row:${index - 1}`;
			return keys.length === size
				? { keys, state: "more", cursor }
				: { keys, state: "incomplete", cursor };
		},
		async count() {
			return BigInt(exact().length);
		},
		async pageWithTotal(size, after) {
			const all = exact();
			const start = decode("key:", after);
			const keys = all.slice(start, start + size);
			const next = start + keys.length;
			const page: QueryPage =
				next >= all.length
					? { keys, state: "end", cursor: null }
					: { keys, state: "more", cursor: `key:${next - 1}` };
			return { page, total: BigInt(all.length) };
		},
	};
}

// ---------------------------------------------------------------------------------------------
// The documents application
// ---------------------------------------------------------------------------------------------

/** tenant, doc, project_id, title, visibility, archived, has_archived */
type DocumentTuple = readonly [string, string, string, string, string, boolean | null, boolean];

const DOCUMENT_TABLE: readonly DocumentTuple[] = [
	["b", "d9", "p1", "Abacus", "public", null, false],
	["a", "d5", "p2", "Charter", "public", null, false],
	["a", "d1", "p1", "Roadmap", "internal", null, true],
	["b", "d2", "p1", "Aardvark", "public", null, false],
	["a", "d4", "p2", "Budget", "internal", true, true],
	["a", "d3", "p2", "Audit", "internal", null, false],
	["a", "d2", "p1", "Budget", "public", false, true],
];

const documentPolicy: RolebookPolicy = {
	version: "candidate-documents",
	resources: {
		organization: { actions: ["read"] },
		project: { parent: "organization", actions: ["read"] },
		document: { parent: "project", actions: ["read"] },
	},
	roles: {
		reader: { scope: "project", rules: [{ effect: "allow", permission: "document:read" }] },
		editor: {
			scope: "project",
			inherits: ["reader"],
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		withheld: { scope: "document", rules: [{ effect: "deny", permission: "document:read" }] },
	},
};

const documentReader = { type: "user", id: "reader-1" };
const documentTeam = { type: "team", id: "team-1" };
const documentBinding: BindInput = {
	subject: documentReader,
	principals: [documentTeam],
	assignments: [
		{
			subject: documentTeam,
			role: "editor",
			scope: { resource: { type: "project", id: "p1" }, appliesTo: "descendants" },
		},
		{
			subject: documentReader,
			role: "reader",
			scope: { resource: { type: "project", id: "p2" }, appliesTo: "descendants" },
		},
		{
			subject: documentReader,
			role: "withheld",
			scope: { resource: { type: "document", id: "d3" }, appliesTo: "self" },
		},
		{
			subject: documentReader,
			role: "reader",
			scope: { resource: { type: "project", id: "b-p7" }, appliesTo: "descendants" },
		},
	],
};

export function documentCandidate(options: { tenant?: string; budget?: number } = {}) {
	const tenant = options.tenant ?? "a";
	return checkedList<DocumentTuple>({
		rows: DOCUMENT_TABLE.filter((row) => row[0] === tenant),
		key: (row) => row[1],
		order: (left, right) =>
			codePointCompare(left[3], right[3]) || codePointCompare(left[1], right[1]),
		resource: ([org, doc, project, , visibility, archived, hasArchived]) =>
			trustedResource(
				{ type: "document", id: doc },
				[
					{ type: "project", id: project },
					{ type: "organization", id: org },
				],
				hasArchived ? { visibility, archived } : { visibility },
			),
		policy: documentPolicy,
		binding: documentBinding,
		permission: "document:read",
		budget: options.budget ?? 1_000,
	});
}

// ---------------------------------------------------------------------------------------------
// The tickets application
// ---------------------------------------------------------------------------------------------

export const ACTOR = "0b6f5c1e-7a2d-4c3b-9e8f-1a2b3c4d5e6f";
const OTHER = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const QUEUE_ID = "11111111-1111-4111-8111-111111111111";

/** tenant suffix, ticket, subject, owner_id, has_owner */
type TicketTuple = readonly [string, string, string, string | null, boolean];

const TICKET_TABLE: readonly TicketTuple[] = [
	["02", "a0000000-0000-4000-8000-000000000003", "laptop", null, false],
	["02", "a0000000-0000-4000-8000-000000000002", "printer", OTHER, true],
	["02", "a0000000-0000-4000-8000-000000000001", "printer", ACTOR, true],
	["03", "b0000000-0000-4000-8000-000000000003", "email", null, true],
	["03", "b0000000-0000-4000-8000-000000000002", "vpn", ACTOR.toUpperCase(), true],
	["03", "b0000000-0000-4000-8000-000000000001", "vpn", ACTOR, true],
	["04", "c0000000-0000-4000-8000-000000000006", "zulu", null, false],
	["04", "c0000000-0000-4000-8000-000000000005", "zulu", OTHER, true],
	["04", "c0000000-0000-4000-8000-000000000001", "gamma", ACTOR, true],
	["04", "c0000000-0000-4000-8000-000000000002", "beta", ACTOR, true],
	["04", "c0000000-0000-4000-8000-000000000003", "alpha", ACTOR, true],
	["04", "c0000000-0000-4000-8000-000000000004", "alpha", ACTOR, true],
	["05", "d0000000-0000-4000-8000-000000000008", "h", null, false],
	["05", "d0000000-0000-4000-8000-000000000007", "g", ACTOR, true],
	["05", "d0000000-0000-4000-8000-000000000006", "f", OTHER, true],
	["05", "d0000000-0000-4000-8000-000000000005", "e", OTHER, true],
	["05", "d0000000-0000-4000-8000-000000000004", "d", ACTOR, true],
	["05", "d0000000-0000-4000-8000-000000000003", "c", OTHER, true],
	["05", "d0000000-0000-4000-8000-000000000002", "b", OTHER, true],
	["05", "d0000000-0000-4000-8000-000000000001", "a", OTHER, true],
	["06", "e0000000-0000-4000-8000-000000000006", "ｚ wide", ACTOR, true],
	["06", "e0000000-0000-4000-8000-000000000005", "zebra", ACTOR, true],
	["06", "e0000000-0000-4000-8000-000000000004", "Zebra", ACTOR, true],
	["06", "e0000000-0000-4000-8000-000000000003", "été", ACTOR, true],
	["06", "e0000000-0000-4000-8000-000000000002", "ｚ wide", ACTOR, true],
	["06", "e0000000-0000-4000-8000-000000000001", "\u{1F600} launch", ACTOR, true],
	["ff", "a0000000-0000-4000-8000-000000000002", "printer", ACTOR, true],
	["ff", "f0000000-0000-4000-8000-000000000001", "aaa", ACTOR, true],
];

const ticketPolicy: RolebookPolicy = {
	version: "candidate-tickets",
	resources: {
		queue: { actions: ["read"] },
		ticket: { parent: "queue", actions: ["read"] },
	},
	roles: {
		queue_owner_reader: {
			scope: "queue",
			rules: [
				{
					effect: "allow",
					permission: "ticket:read",
					where: { fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
				},
			],
		},
		ticket_withheld: { scope: "ticket", rules: [{ effect: "deny", permission: "ticket:read" }] },
	},
};

const ticketActor = { type: "user", id: ACTOR };
const ticketBinding: BindInput = {
	subject: ticketActor,
	assignments: [
		{
			subject: ticketActor,
			role: "queue_owner_reader",
			scope: { resource: { type: "queue", id: QUEUE_ID }, appliesTo: "descendants" },
		},
		{
			subject: ticketActor,
			role: "ticket_withheld",
			scope: {
				resource: { type: "ticket", id: "b0000000-0000-4000-8000-000000000001" },
				appliesTo: "self",
			},
		},
	],
};

/** Tenant uuids are `00000000-0000-4000-8000-0000000000<suffix>`. */
export function ticketCandidate(tenant: string, budget = 1_000): QueryCandidate {
	const suffix = tenant.slice(-2);
	return checkedList<TicketTuple>({
		rows: TICKET_TABLE.filter((row) => row[0] === suffix),
		key: (row) => row[1],
		order: (left, right) =>
			codePointCompare(left[2], right[2]) || codePointCompare(left[1], right[1]),
		resource: ([, id, , owner, hasOwner]) =>
			trustedResource(
				{ type: "ticket", id },
				[{ type: "queue", id: QUEUE_ID }],
				hasOwner ? { ownerId: owner } : {},
			),
		policy: ticketPolicy,
		binding: ticketBinding,
		permission: "ticket:read",
		budget,
	});
}

// ---------------------------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------------------------

/** Serves a fixed key list as exact pages; used to build deliberately wrong orderings. */
export function listedCandidate(keys: readonly string[]): QueryCandidate {
	const slice = (size: number, after: string | null) => {
		const start = after === null ? 0 : Number(after.slice(4)) + 1;
		const page = keys.slice(start, start + size);
		const next = start + page.length;
		return next >= keys.length
			? ({ keys: page, state: "end", cursor: null } as const)
			: ({ keys: page, state: "more", cursor: `pos:${next - 1}` } as const);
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

/** Every observed key per traversal, for asserting identical membership across page sizes. */
export async function collect(
	candidate: QueryCandidate,
	size: number,
): Promise<{ page: string[]; pageWithTotal: string[]; totals: bigint[] }> {
	const page: string[] = [];
	const pageWithTotal: string[] = [];
	const totals: bigint[] = [await candidate.count()];
	let after: string | null = null;
	for (;;) {
		const result: QueryPage = await candidate.page(size, after);
		page.push(...result.keys);
		if (result.state === "end") break;
		after = result.cursor;
	}
	after = null;
	for (;;) {
		const result: { page: QueryPage; total: bigint } = await candidate.pageWithTotal(size, after);
		pageWithTotal.push(...result.page.keys);
		totals.push(result.total);
		if (result.page.state === "end") break;
		after = result.page.cursor;
	}
	return { page, pageWithTotal, totals };
}
