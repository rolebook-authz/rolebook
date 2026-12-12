/**
 * The independent reference side of the differential tests: literal fixture rows, the expected
 * business order, the point endpoint's loader and the authority for each fixture. Candidates never
 * import this module; their rows, ordering and loaders are written separately in
 * `candidates.ts`.
 */
import { type BindInput, type RolebookPolicy, trustedResource } from "@rolebook/core";
import type { QueryOracle } from "../src/index.js";

// ---------------------------------------------------------------------------------------------
// Documents in projects (library.documents, text keys, ordered by title then key)
// ---------------------------------------------------------------------------------------------

interface DocumentRow {
	readonly tenant: string;
	readonly doc: string;
	readonly projectId: string;
	readonly title: string;
	readonly visibility: "public" | "internal";
	readonly archived: boolean | null;
	readonly hasArchived: boolean;
}

/** Tenant `a` has five documents over two projects; tenant `b` collides on `d2` and owns `d9`. */
export const DOCUMENT_ROWS: readonly DocumentRow[] = [
	{
		tenant: "a",
		doc: "d1",
		projectId: "p1",
		title: "Roadmap",
		visibility: "internal",
		archived: null,
		hasArchived: true,
	},
	{
		tenant: "a",
		doc: "d2",
		projectId: "p1",
		title: "Budget",
		visibility: "public",
		archived: false,
		hasArchived: true,
	},
	{
		tenant: "a",
		doc: "d3",
		projectId: "p2",
		title: "Audit",
		visibility: "internal",
		archived: null,
		hasArchived: false,
	},
	{
		tenant: "a",
		doc: "d4",
		projectId: "p2",
		title: "Budget",
		visibility: "internal",
		archived: true,
		hasArchived: true,
	},
	{
		tenant: "a",
		doc: "d5",
		projectId: "p2",
		title: "Charter",
		visibility: "public",
		archived: null,
		hasArchived: false,
	},
	{
		tenant: "b",
		doc: "d2",
		projectId: "p1",
		title: "Aardvark",
		visibility: "public",
		archived: null,
		hasArchived: false,
	},
	{
		tenant: "b",
		doc: "d9",
		projectId: "p1",
		title: "Abacus",
		visibility: "public",
		archived: null,
		hasArchived: false,
	},
];

export const DOCUMENT_POLICY: RolebookPolicy = {
	version: "reference-documents",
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

const reader = { type: "user", id: "reader-1" } as const;
const team = { type: "team", id: "team-1" } as const;

/**
 * Project p1 through an inherited role held by the reader's team, project p2 directly, a
 * document-specific deny on d3, and a membership in the other tenant's project.
 */
export const DOCUMENT_BINDING: BindInput = {
	subject: reader,
	principals: [team],
	assignments: [
		{
			subject: team,
			role: "editor",
			scope: { resource: { type: "project", id: "p1" }, appliesTo: "descendants" },
		},
		{
			subject: reader,
			role: "reader",
			scope: { resource: { type: "project", id: "p2" }, appliesTo: "descendants" },
		},
		{
			subject: reader,
			role: "withheld",
			scope: { resource: { type: "document", id: "d3" }, appliesTo: "self" },
		},
		{
			subject: reader,
			role: "reader",
			scope: { resource: { type: "project", id: "b-p7" }, appliesTo: "descendants" },
		},
	],
};

/** The authorized documents of tenant `a` in title, then key, order. */
export const DOCUMENT_EXPECTED = ["d2", "d4", "d5", "d1"] as const;

const encoder = new TextEncoder();

/** Binary comparison of UTF-8 encodings, as `COLLATE "C"` orders text. */
export function utf8Compare(left: string, right: string): number {
	return Buffer.compare(Buffer.from(encoder.encode(left)), Buffer.from(encoder.encode(right)));
}

function documentResource(row: DocumentRow) {
	const attributes: Record<string, unknown> = { visibility: row.visibility };
	if (row.hasArchived) attributes.archived = row.archived;
	return trustedResource(
		{ type: "document", id: row.doc },
		[
			{ type: "project", id: row.projectId },
			{ type: "organization", id: row.tenant },
		],
		attributes,
	);
}

export interface DocumentOracleOptions {
	readonly tenant?: string;
	readonly policy?: unknown;
	readonly binding?: BindInput;
}

export function documentOracle(options: DocumentOracleOptions = {}): QueryOracle {
	const tenant = options.tenant ?? "a";
	const rows = () => DOCUMENT_ROWS.filter((row) => row.tenant === tenant);
	return {
		async authority() {
			return {
				policy: (options.policy ?? DOCUMENT_POLICY) as RolebookPolicy,
				binding: options.binding ?? DOCUMENT_BINDING,
				permission: "document:read",
			};
		},
		async keys() {
			return rows()
				.slice()
				.sort(
					(left, right) => utf8Compare(left.title, right.title) || utf8Compare(left.doc, right.doc),
				)
				.map((row) => row.doc);
		},
		async load(key) {
			const row = rows().find((candidate) => candidate.doc === key);
			if (!row) throw new Error(`reference fixture has no document ${key}`);
			return documentResource(row);
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Tickets with owners (service.tickets, uuid keys, ordered by subject bytes then key)
// ---------------------------------------------------------------------------------------------

interface TicketRow {
	readonly tenant: string;
	readonly ticket: string;
	readonly queueId: string;
	readonly subject: string;
	readonly ownerId: string | null;
	readonly hasOwner: boolean;
}

export const TICKET_ACTOR = "0b6f5c1e-7a2d-4c3b-9e8f-1a2b3c4d5e6f";
const OTHER_ACTOR = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
/** The actor id in a noncanonical (upper-case) spelling; Core compares ids exactly. */
const NONCANONICAL_ACTOR = TICKET_ACTOR.toUpperCase();

export const TICKET_TENANTS = {
	empty: "00000000-0000-4000-8000-000000000001",
	one: "00000000-0000-4000-8000-000000000002",
	denied: "00000000-0000-4000-8000-000000000003",
	multiple: "00000000-0000-4000-8000-000000000004",
	sparse: "00000000-0000-4000-8000-000000000005",
	text: "00000000-0000-4000-8000-000000000006",
	foreign: "00000000-0000-4000-8000-0000000000ff",
} as const;

const QUEUE = "11111111-1111-4111-8111-111111111111";
const T = TICKET_TENANTS;

function ticket(
	tenant: string,
	key: string,
	subject: string,
	ownerId: string | null,
	hasOwner = true,
): TicketRow {
	return { tenant, ticket: key, queueId: QUEUE, subject, ownerId, hasOwner };
}

export const TICKET_ROWS: readonly TicketRow[] = [
	// one: a single owned ticket among denied or unowned ones
	ticket(T.one, "a0000000-0000-4000-8000-000000000001", "printer", TICKET_ACTOR),
	ticket(T.one, "a0000000-0000-4000-8000-000000000002", "printer", OTHER_ACTOR),
	ticket(T.one, "a0000000-0000-4000-8000-000000000003", "laptop", null, false),
	// denied: owned by the actor but directly withheld, owned by a noncanonical id, owner null
	ticket(T.denied, "b0000000-0000-4000-8000-000000000001", "vpn", TICKET_ACTOR),
	ticket(T.denied, "b0000000-0000-4000-8000-000000000002", "vpn", NONCANONICAL_ACTOR),
	ticket(T.denied, "b0000000-0000-4000-8000-000000000003", "email", null, true),
	// multiple: four owned tickets, two denied rows at the end of the order
	ticket(T.multiple, "c0000000-0000-4000-8000-000000000004", "alpha", TICKET_ACTOR),
	ticket(T.multiple, "c0000000-0000-4000-8000-000000000003", "alpha", TICKET_ACTOR),
	ticket(T.multiple, "c0000000-0000-4000-8000-000000000002", "beta", TICKET_ACTOR),
	ticket(T.multiple, "c0000000-0000-4000-8000-000000000001", "gamma", TICKET_ACTOR),
	ticket(T.multiple, "c0000000-0000-4000-8000-000000000005", "zulu", OTHER_ACTOR),
	ticket(T.multiple, "c0000000-0000-4000-8000-000000000006", "zulu", null, false),
	// sparse: a run of denied rows before, between and after the owned ones
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000001", "a", OTHER_ACTOR),
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000002", "b", OTHER_ACTOR),
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000003", "c", OTHER_ACTOR),
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000004", "d", TICKET_ACTOR),
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000005", "e", OTHER_ACTOR),
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000006", "f", OTHER_ACTOR),
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000007", "g", TICKET_ACTOR),
	ticket(T.sparse, "d0000000-0000-4000-8000-000000000008", "h", null, false),
	// text: astral, high-BMP, accented and ASCII subjects; UTF-8 byte order differs from UTF-16
	ticket(T.text, "e0000000-0000-4000-8000-000000000001", "\u{1F600} launch", TICKET_ACTOR),
	ticket(T.text, "e0000000-0000-4000-8000-000000000002", "ｚ wide", TICKET_ACTOR),
	ticket(T.text, "e0000000-0000-4000-8000-000000000003", "été", TICKET_ACTOR),
	ticket(T.text, "e0000000-0000-4000-8000-000000000004", "Zebra", TICKET_ACTOR),
	ticket(T.text, "e0000000-0000-4000-8000-000000000005", "zebra", TICKET_ACTOR),
	ticket(T.text, "e0000000-0000-4000-8000-000000000006", "ｚ wide", TICKET_ACTOR),
	// foreign tenant: shares a key with `one` and owns a ticket for the same actor
	ticket(T.foreign, "a0000000-0000-4000-8000-000000000002", "printer", TICKET_ACTOR),
	ticket(T.foreign, "f0000000-0000-4000-8000-000000000001", "aaa", TICKET_ACTOR),
];

/** The authorized tickets per tenant, in subject-byte then key order. */
export const TICKET_EXPECTED: Readonly<Record<keyof typeof TICKET_TENANTS, readonly string[]>> = {
	empty: [],
	one: ["a0000000-0000-4000-8000-000000000001"],
	denied: [],
	multiple: [
		"c0000000-0000-4000-8000-000000000003",
		"c0000000-0000-4000-8000-000000000004",
		"c0000000-0000-4000-8000-000000000002",
		"c0000000-0000-4000-8000-000000000001",
	],
	sparse: ["d0000000-0000-4000-8000-000000000004", "d0000000-0000-4000-8000-000000000007"],
	text: [
		"e0000000-0000-4000-8000-000000000004",
		"e0000000-0000-4000-8000-000000000005",
		"e0000000-0000-4000-8000-000000000003",
		"e0000000-0000-4000-8000-000000000002",
		"e0000000-0000-4000-8000-000000000006",
		"e0000000-0000-4000-8000-000000000001",
	],
	foreign: ["a0000000-0000-4000-8000-000000000002", "f0000000-0000-4000-8000-000000000001"],
};

export const TICKET_POLICY: RolebookPolicy = {
	version: "reference-tickets",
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

const actor = { type: "user", id: TICKET_ACTOR } as const;

export const TICKET_BINDING: BindInput = {
	subject: actor,
	assignments: [
		{
			subject: actor,
			role: "queue_owner_reader",
			scope: { resource: { type: "queue", id: QUEUE }, appliesTo: "descendants" },
		},
		{
			subject: actor,
			role: "ticket_withheld",
			scope: {
				resource: { type: "ticket", id: "b0000000-0000-4000-8000-000000000001" },
				appliesTo: "self",
			},
		},
	],
};

function ticketResource(row: TicketRow) {
	const attributes: Record<string, unknown> = {};
	if (row.hasOwner) attributes.ownerId = row.ownerId;
	return trustedResource(
		{ type: "ticket", id: row.ticket },
		[{ type: "queue", id: row.queueId }],
		attributes,
	);
}

export function ticketOracle(tenant: keyof typeof TICKET_TENANTS): QueryOracle {
	const id = TICKET_TENANTS[tenant];
	const rows = () => TICKET_ROWS.filter((row) => row.tenant === id);
	return {
		async authority() {
			return { policy: TICKET_POLICY, binding: TICKET_BINDING, permission: "ticket:read" };
		},
		async keys() {
			return rows()
				.slice()
				.sort(
					(left, right) =>
						utf8Compare(left.subject, right.subject) || utf8Compare(left.ticket, right.ticket),
				)
				.map((row) => row.ticket);
		},
		async load(key) {
			const row = rows().find((candidate) => candidate.ticket === key);
			if (!row) throw new Error(`reference fixture has no ticket ${key}`);
			return ticketResource(row);
		},
	};
}

// ---------------------------------------------------------------------------------------------
// The broken-example fixtures (merge cases 3 to 11)
//
// One reference per packaged example in `fixtures/broken`, written from its own literal rows,
// policy and binding. Nothing here is read from the examples; the examples never import this
// module.
// ---------------------------------------------------------------------------------------------

interface ReferenceRow {
	readonly tenant: string;
	readonly key: string;
	readonly sort: string;
	readonly type: string;
	readonly ancestors: readonly { readonly type: string; readonly id: string }[];
	readonly attributes: Readonly<Record<string, unknown>>;
}

interface ReferenceFixture {
	readonly tenant: string;
	readonly rows: readonly ReferenceRow[];
	readonly policy: RolebookPolicy;
	readonly binding: BindInput;
	readonly permission: string;
}

/** A reference over literal rows: tenant filter, (sort, key) byte order and a tenant-scoped load. */
function literalOracle(fixture: () => ReferenceFixture): QueryOracle {
	const rows = () => {
		const current = fixture();
		return current.rows.filter((row) => row.tenant === current.tenant);
	};
	return {
		async authority() {
			const { policy, binding, permission } = fixture();
			return { policy, binding, permission };
		},
		async keys() {
			return rows()
				.slice()
				.sort(
					(left, right) => utf8Compare(left.sort, right.sort) || utf8Compare(left.key, right.key),
				)
				.map((row) => row.key);
		},
		async load(key) {
			const row = rows().find((candidate) => candidate.key === key);
			if (!row) throw new Error(`reference fixture has no row ${key}`);
			return trustedResource({ type: row.type, id: row.key }, row.ancestors, row.attributes);
		},
	};
}

const USER = { type: "user", id: "u-1" } as const;

const QUEUED_TICKET_POLICY: RolebookPolicy = {
	version: "reference-owned-tickets",
	resources: { queue: { actions: ["read"] }, ticket: { parent: "queue", actions: ["read"] } },
	roles: {
		owner_reader: {
			scope: "queue",
			rules: [
				{
					effect: "allow",
					permission: "ticket:read",
					where: { fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
				},
			],
		},
	},
};

const QUEUE_READER: BindInput = {
	subject: USER,
	assignments: [
		{
			subject: USER,
			role: "owner_reader",
			scope: { resource: { type: "queue", id: "q-1" }, appliesTo: "descendants" },
		},
	],
};

function queued(
	tenant: string,
	key: string,
	subject: string,
	attributes: Readonly<Record<string, unknown>>,
): ReferenceRow {
	return {
		tenant,
		key,
		sort: subject,
		type: "ticket",
		ancestors: [{ type: "queue", id: "q-1" }],
		attributes,
	};
}

/** Case 3: acme and globex share `t-2` with opposite owners; `t-9` exists in globex only. */
export function dropTenantOracle(): QueryOracle {
	const rows = [
		queued("acme", "t-1", "alpha", { ownerId: "u-1" }),
		queued("acme", "t-2", "beta", { ownerId: "u-2" }),
		queued("acme", "t-3", "gamma", { ownerId: "u-1" }),
		queued("globex", "t-2", "bravo", { ownerId: "u-1" }),
		queued("globex", "t-9", "aardvark", { ownerId: "u-1" }),
	];
	const fixture: ReferenceFixture = {
		tenant: "acme",
		rows,
		policy: QUEUED_TICKET_POLICY,
		binding: QUEUE_READER,
		permission: "ticket:read",
	};
	return literalOracle(() => fixture);
}

/**
 * Case 4: owners and creators are opposite on `t-1` and `t-2`; the actor both owns and created
 * `t-3`, and is neither on `t-4`.
 */
export function swapOwnerActorOracle(): QueryOracle {
	const fixture: ReferenceFixture = {
		tenant: "acme",
		rows: [
			queued("acme", "t-1", "alpha", { ownerId: "u-1", creatorId: "u-2" }),
			queued("acme", "t-2", "beta", { ownerId: "u-2", creatorId: "u-1" }),
			queued("acme", "t-3", "gamma", { ownerId: "u-1", creatorId: "u-1" }),
			queued("acme", "t-4", "delta", { ownerId: "u-2", creatorId: "u-3" }),
		],
		policy: QUEUED_TICKET_POLICY,
		binding: QUEUE_READER,
		permission: "ticket:read",
	};
	return literalOracle(() => fixture);
}

/** Case 5: unassigned tickets are readable; a missing, a present null and a non-null owner. */
export function collapsePresenceOracle(): QueryOracle {
	const policy: RolebookPolicy = {
		version: "reference-unassigned-tickets",
		resources: { queue: { actions: ["read"] }, ticket: { parent: "queue", actions: ["read"] } },
		roles: {
			owner_reader: {
				scope: "queue",
				rules: [
					{
						effect: "allow",
						permission: "ticket:read",
						where: { fact: "resource.ownerId", operator: "exists", value: false },
					},
				],
			},
		},
	};
	const fixture: ReferenceFixture = {
		tenant: "acme",
		rows: [
			queued("acme", "t-1", "alpha", {}),
			queued("acme", "t-2", "beta", { ownerId: null }),
			queued("acme", "t-3", "gamma", { ownerId: "u-2" }),
		],
		policy,
		binding: QUEUE_READER,
		permission: "ticket:read",
	};
	return literalOracle(() => fixture);
}

const PROJECT_DOCUMENTS = {
	organization: { actions: ["read"] },
	project: { parent: "organization", actions: ["read"] },
	document: { parent: "project", actions: ["read"] },
} as const;

function filed(tenant: string, key: string, title: string, project: string): ReferenceRow {
	return {
		tenant,
		key,
		sort: title,
		type: "document",
		ancestors: [
			{ type: "project", id: project },
			{ type: "organization", id: tenant },
		],
		attributes: {},
	};
}

const projectScope = (id: string) =>
	({ resource: { type: "project", id }, appliesTo: "descendants" }) as const;

/**
 * Case 6: a resource-wide project allow, a field-restricted deny on `d-2` and a resource-wide deny
 * on `d-3`.
 */
export function dropFieldDenyOracle(): QueryOracle {
	const policy: RolebookPolicy = {
		version: "reference-field-deny",
		resources: PROJECT_DOCUMENTS,
		roles: {
			project_reader: {
				scope: "project",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
			body_redacted: {
				scope: "document",
				rules: [{ effect: "deny", permission: "document:read", fields: ["body"] }],
			},
			withheld: { scope: "document", rules: [{ effect: "deny", permission: "document:read" }] },
		},
	};
	const fixture: ReferenceFixture = {
		tenant: "acme",
		rows: [
			filed("acme", "d-1", "alpha", "p-1"),
			filed("acme", "d-2", "beta", "p-1"),
			filed("acme", "d-3", "gamma", "p-1"),
		],
		policy,
		binding: {
			subject: USER,
			assignments: [
				{ subject: USER, role: "project_reader", scope: projectScope("p-1") },
				{
					subject: USER,
					role: "withheld",
					scope: { resource: { type: "document", id: "d-3" }, appliesTo: "self" },
				},
				{
					subject: USER,
					role: "body_redacted",
					scope: { resource: { type: "document", id: "d-2" }, appliesTo: "self" },
				},
			],
		},
		permission: "document:read",
	};
	return literalOracle(() => fixture);
}

/** Case 7: the sole allow is inherited from `viewer` through `lead`, held by the actor's team. */
export function lostInheritanceOracle(): QueryOracle {
	const team = { type: "team", id: "team-1" } as const;
	const policy: RolebookPolicy = {
		version: "reference-inherited-viewer",
		resources: PROJECT_DOCUMENTS,
		roles: {
			viewer: { scope: "project", rules: [{ effect: "allow", permission: "document:read" }] },
			lead: {
				scope: "project",
				inherits: ["viewer"],
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	};
	const fixture: ReferenceFixture = {
		tenant: "acme",
		rows: [filed("acme", "d-1", "alpha", "p-1"), filed("acme", "d-2", "beta", "p-2")],
		policy,
		binding: {
			subject: USER,
			principals: [team],
			assignments: [{ subject: team, role: "lead", scope: projectScope("p-1") }],
		},
		permission: "document:read",
	};
	return literalOracle(() => fixture);
}

/**
 * Case 8: an unrelated subject holds the undefined role `auditor`; `empty` has no rows. In the
 * sibling `granted`, the actor and the unrelated subject each hold the defined `reader` role.
 */
export function ignoreInvalidAssignmentOracle(
	tenant: "acme" | "empty",
	assignments: "unknown-role" | "granted" = "unknown-role",
): QueryOracle {
	const unrelated = { type: "user", id: "u-9" } as const;
	const policy: RolebookPolicy = {
		version: "reference-unknown-role",
		resources: PROJECT_DOCUMENTS,
		roles: {
			reader: { scope: "organization", rules: [{ effect: "allow", permission: "document:read" }] },
		},
	};
	const organization = {
		resource: { type: "organization", id: tenant },
		appliesTo: "descendants",
	} as const;
	const fixture: ReferenceFixture = {
		tenant,
		rows: [filed("acme", "d-1", "alpha", "p-1"), filed("acme", "d-2", "beta", "p-1")],
		policy,
		binding: {
			subject: USER,
			assignments:
				assignments === "unknown-role"
					? [{ subject: unrelated, role: "auditor", scope: organization }]
					: [
							{ subject: USER, role: "reader", scope: organization },
							{ subject: unrelated, role: "reader", scope: organization },
						],
		},
		permission: "document:read",
	};
	return literalOracle(() => fixture);
}

const PROJECT_READER_POLICY: RolebookPolicy = {
	version: "reference-project-reader",
	resources: PROJECT_DOCUMENTS,
	roles: {
		reader: { scope: "project", rules: [{ effect: "allow", permission: "document:read" }] },
	},
};

/** Case 9: five readable documents in `p-1`, two of them titled "b", and one in `p-2`. */
export function skipLookaheadOracle(): QueryOracle {
	const fixture: ReferenceFixture = {
		tenant: "acme",
		rows: [
			filed("acme", "d-1", "a", "p-1"),
			filed("acme", "d-2", "b", "p-1"),
			filed("acme", "d-3", "b", "p-1"),
			filed("acme", "d-6", "c", "p-2"),
			filed("acme", "d-4", "d", "p-1"),
			filed("acme", "d-5", "e", "p-1"),
		],
		policy: PROJECT_READER_POLICY,
		binding: {
			subject: USER,
			assignments: [{ subject: USER, role: "reader", scope: projectScope("p-1") }],
		},
		permission: "document:read",
	};
	return literalOracle(() => fixture);
}

/**
 * Case 10: `d-1` is shared with the actor and with its team; `d-2` with the actor only; `d-3` with
 * an unrelated user only.
 */
export function countJoinDuplicatesOracle(): QueryOracle {
	const team = { type: "team", id: "team-1" } as const;
	const shared = (id: string) =>
		({ resource: { type: "document", id }, appliesTo: "self" }) as const;
	const policy: RolebookPolicy = {
		version: "reference-shares",
		resources: PROJECT_DOCUMENTS,
		roles: {
			share_viewer: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
		},
	};
	const fixture: ReferenceFixture = {
		tenant: "acme",
		rows: [
			filed("acme", "d-1", "alpha", "p-1"),
			filed("acme", "d-2", "beta", "p-1"),
			filed("acme", "d-3", "gamma", "p-1"),
		],
		policy,
		binding: {
			subject: USER,
			principals: [team],
			assignments: [
				{ subject: USER, role: "share_viewer", scope: shared("d-1") },
				{ subject: team, role: "share_viewer", scope: shared("d-1") },
				{ subject: USER, role: "share_viewer", scope: shared("d-2") },
				{ subject: { type: "user", id: "u-7" }, role: "share_viewer", scope: shared("d-3") },
			],
		},
		permission: "document:read",
	};
	return literalOracle(() => fixture);
}

/**
 * Case 11: the reference reads the assignment at the current revision on every call. At `granted`
 * the actor's sole assignment is a reader role on `p-1`; at `revoked` it has none. `d-3` is in
 * `p-2` and is never readable.
 */
export function staleAuthorityOracle(clock: {
	readonly revision: "granted" | "revoked";
}): QueryOracle {
	const rows = [
		filed("acme", "d-1", "alpha", "p-1"),
		filed("acme", "d-2", "beta", "p-1"),
		filed("acme", "d-3", "gamma", "p-2"),
	];
	return literalOracle(() => ({
		tenant: "acme",
		rows,
		policy: PROJECT_READER_POLICY,
		binding: {
			subject: USER,
			assignments:
				clock.revision === "granted"
					? [{ subject: USER, role: "reader", scope: projectScope("p-1") }]
					: [],
		},
		permission: "document:read",
	}));
}

// ---------------------------------------------------------------------------------------------
// handwritten-postgres (merge case 17)
// ---------------------------------------------------------------------------------------------

/** Runs one parameterized statement on the reference side's own connection. */
export type ReferenceSql = (
	text: string,
	values: readonly string[],
) => Promise<readonly Record<string, unknown>[]>;

/**
 * Every document of tenant `a` in the fixture, in key (byte) order: the literal enumeration.
 * `doc-Z` sorts before `doc-a` in byte order (`COLLATE "C"`), unlike a linguistic collation.
 */
export const POSTGRES_TENANT_A_KEYS = [
	"doc-01",
	"doc-02",
	"doc-03",
	"doc-05",
	"doc-07",
	"doc-Z",
	"doc-a",
] as const;

/** The reference's own actor. The candidate states its actor separately, from its own literal. */
const POSTGRES_ACTOR = "u-1";

const POSTGRES_POLICY: RolebookPolicy = {
	version: "reference-postgres-owners",
	resources: PROJECT_DOCUMENTS,
	roles: {
		owner_reader: {
			scope: "organization",
			rules: [
				{
					effect: "allow",
					permission: "document:read",
					where: { fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
				},
			],
		},
	},
};

/**
 * The reference for tenant `a`: a literal ordered key list, facts loaded per (tenant, key) with a
 * parameterized statement, decided by Core. It shares no SQL with the candidate.
 */
export function postgresDocumentOracle(sql: ReferenceSql, schema: string): QueryOracle {
	if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error("unexpected schema name");
	const tenant = "a";
	const actor = { type: "user", id: POSTGRES_ACTOR } as const;
	return {
		async authority() {
			return {
				policy: POSTGRES_POLICY,
				binding: {
					subject: actor,
					assignments: [
						{
							subject: actor,
							role: "owner_reader",
							scope: { resource: { type: "organization", id: tenant }, appliesTo: "descendants" },
						},
					],
				},
				permission: "document:read",
			};
		},
		async keys() {
			return [...POSTGRES_TENANT_A_KEYS];
		},
		async load(key) {
			const rows = await sql(
				`SELECT project_id, owner_id FROM "${schema}".documents WHERE tenant = $1 AND doc = $2`,
				[tenant, key],
			);
			const row = rows[0];
			if (rows.length !== 1 || row === undefined)
				throw new Error(`reference fixture has no document ${key}`);
			const { project_id: project, owner_id: owner } = row;
			if (typeof project !== "string" || (owner !== null && typeof owner !== "string"))
				throw new Error(`reference fixture row ${key} has unexpected column types`);
			return trustedResource(
				{ type: "document", id: key },
				[
					{ type: "project", id: project },
					{ type: "organization", id: tenant },
				],
				{ ownerId: owner },
			);
		},
	};
}
