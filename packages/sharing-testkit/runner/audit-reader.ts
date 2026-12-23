/**
 * The contract of the internal audit-reader port (`sharingAuditReader()` in
 * `@rolebook/sharing/internal/transaction-runtime`). Every first-party reader must pass it. It is not
 * part of the published testkit: the port is internal, so adapter suites import this file directly,
 * like the other files here.
 *
 * A fixture stores raw rows, so the suite can hold what no writer produces: rows that do not decode,
 * IDs over the bound, equal instants, and instants between two milliseconds.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type {
	AuditReadEvent,
	AuditReadPage,
	AuditReadPosition,
	AuditReadRequest,
	SharingAuditReader,
} from "@rolebook/sharing/internal/transaction-runtime";

/** One stored audit row, column by column. `null` is SQL `NULL`. */
export interface AuditContractRow {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly eventId: string;
	/** UTC with six fractional digits. The last three are zero unless the store keeps microseconds. */
	readonly occurredAt: string;
	readonly actorType: string;
	readonly actorId: string;
	readonly action: string;
	readonly subjectType: string | null;
	readonly subjectId: string | null;
	readonly invitationId: string | null;
	readonly fromTenantId: string | null;
	readonly toTenantId: string | null;
	readonly idempotencyKey: string;
	readonly incarnationId: string | null;
	readonly source: string | null;
	readonly planDigest: string | null;
	readonly lineageDirect: string | null;
	readonly lineageWitness: string | null;
	/** `false`: store the row without its delivery position, as rows from before delivery have none. */
	readonly hasDeliveryPosition: boolean;
}

export interface AuditReaderFixture {
	/** A reader of an empty audit table of resource type `project`. */
	readonly reader: SharingAuditReader;
	/** Store the rows unchecked, in this order. */
	insert(rows: readonly AuditContractRow[]): Promise<void>;
	close?(): Promise<void>;
}

export interface AuditReaderFactory {
	/** What the store keeps of an instant: PostgreSQL microseconds, SQLite milliseconds. */
	readonly precision: "microsecond" | "millisecond";
	create(): Promise<AuditReaderFixture>;
}

export interface AuditReaderCase {
	readonly name: string;
	run(): Promise<void>;
}

const TENANT = "tenant_a";
const OTHER_TENANT = "tenant_b";
const DAY = Object.freeze({ from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" });
const ORDERS = ["asc", "desc"] as const;

/** An instant of the test day: seconds after 03:00, then its fraction. */
const at = (second: number, fraction = "000000") =>
	`2026-01-02T03:00:${String(second).padStart(2, "0")}.${fraction}Z`;

/** Stored values that must never leave a reader, each recognizable in serialized output. */
const SECRETS = Object.freeze({
	idempotencyKey: "secret-idempotency-key",
	incarnationId: "secret-incarnation",
	source: "secret-source",
	planDigest: "secret-plan-digest",
	lineageDirect: '["secret-lineage-direct","someone@example.test"]',
	lineageWitness: '["secret-lineage-witness","rbk1_secret-token"]',
});

export function auditContractRow(values: Partial<AuditContractRow>): AuditContractRow {
	return {
		tenantId: TENANT,
		resourceId: "project_1",
		eventId: "event_1",
		occurredAt: at(0),
		actorType: "user",
		actorId: "owner",
		action: "member.granted",
		subjectType: "user",
		subjectId: "viewer",
		invitationId: null,
		fromTenantId: null,
		toTenantId: null,
		...SECRETS,
		hasDeliveryPosition: true,
		...values,
	};
}

/**
 * Rows in ascending keyset order. They tie on the instant, and on the instant and the resource. The
 * last two resource IDs order one way by UTF-8 bytes and the other way by UTF-16 units.
 */
const ORDERED = Object.freeze(
	(
		[
			[1, "project_b", "event_9"],
			[2, "project_B", "event_1"],
			[2, "project_a", "Event_2"],
			[2, "project_a", "event_1"],
			[2, "project_a", "event_10"],
			[2, "project_a", "event_2"],
			[2, "project_b", "event_1"],
			[2, "project_\uFF5E", "event_1"],
			[2, "project_\u{1F600}", "event_1"],
			[3, "project_a", "event_0"],
		] as const
	).map(([second, resourceId, eventId]) =>
		auditContractRow({ occurredAt: at(second), resourceId, eventId }),
	),
);
/** The same rows stored in an order that is neither ascending nor descending. */
const SHUFFLED = [5, 0, 8, 3, 9, 1, 6, 4, 7, 2].map((index) => ORDERED[index] as AuditContractRow);

const keyOf = (row: AuditContractRow): AuditReadPosition => ({
	occurredAt: row.occurredAt,
	resourceId: row.resourceId,
	eventId: row.eventId,
});
const inOrder = <T>(order: "asc" | "desc", ascending: readonly T[]): readonly T[] =>
	order === "asc" ? ascending : ascending.toReversed();
const positions = (page: AuditReadPage) => page.rows.map((row) => row.position);

function request(values: Partial<AuditReadRequest> = {}): AuditReadRequest {
	return {
		tenantId: TENANT,
		resourceType: "project",
		range: DAY,
		order: "asc",
		limit: 100,
		scanLimit: 500,
		...values,
	};
}

/** Follow `next` to the end. Every page keeps its limits, and the walk always moves on. */
async function walk(
	reader: SharingAuditReader,
	input: AuditReadRequest,
	maxPages: number,
): Promise<{ readonly found: AuditReadPosition[]; readonly pages: AuditReadPage[] }> {
	const found: AuditReadPosition[] = [];
	const pages: AuditReadPage[] = [];
	let after = input.after;
	for (;;) {
		const page = await reader.read(after ? { ...input, after } : input);
		pages.push(page);
		found.push(...positions(page));
		assert.ok(page.rows.length <= Math.min(input.limit, input.scanLimit), "page over its limits");
		assert.equal(page.next === null, page.exhausted, "next must be null exactly when exhausted");
		if (page.exhausted) return { found, pages };
		assert.notDeepEqual(page.next, after, "a page that goes on must move on");
		assert.ok(pages.length < maxPages, "the walk does not end");
		after = page.next;
	}
}

async function refuses(
	operation: Promise<unknown>,
	code: "INVALID_AUDIT_ROW" | "INVALID_REQUEST",
	message: string,
): Promise<void> {
	const error = await operation.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	assert.ok(error instanceof Error, `${message}: the read must be refused`);
	assert.equal((error as Error & { code?: unknown }).code, code, message);
	// One fixed text per code, with nothing of the row or the request in it or attached to it.
	assert.equal(
		error.message,
		code === "INVALID_AUDIT_ROW"
			? "A stored audit row does not decode"
			: "The audit read request is not valid",
	);
	assert.deepEqual(Object.keys(error).sort(), ["code", "name"]);
	assert.equal(error.cause, undefined);
}

const MOVED = Object.freeze({ fromTenantId: TENANT, toTenantId: OTHER_TENANT });
const NO_SUBJECT = Object.freeze({ subjectType: null, subjectId: null });
const REQUIRED_KEYS = [
	"action",
	"actor",
	"id",
	"occurredAt",
	"resourceId",
	"resourceType",
	"tenantId",
];
/** Every Sharing audit action, the columns its writers fill, and the optional keys it releases. */
const ACTIONS: readonly (readonly [
	AuditReadEvent["action"],
	Partial<AuditContractRow>,
	readonly string[],
])[] = [
	["member.granted", {}, ["subject"]],
	["member.role_changed", {}, ["subject"]],
	["member.revoked", {}, ["subject"]],
	["member.left", { subjectId: "owner" }, ["subject"]],
	["ownership.transferred", {}, ["subject"]],
	["invitation.issued", { ...NO_SUBJECT, invitationId: "invitation_1" }, ["invitationId"]],
	["invitation.consumed", { invitationId: "invitation_1" }, ["invitationId", "subject"]],
	["invitation.revoked", { ...NO_SUBJECT, invitationId: "invitation_1" }, ["invitationId"]],
	["resource.initialized", {}, ["subject"]],
	["resource.deleted", NO_SUBJECT, []],
	["resource.moved", { ...NO_SUBJECT, ...MOVED }, ["fromTenantId", "toTenantId"]],
];
const ACTION_ROWS = ACTIONS.map(([action, columns], index) =>
	auditContractRow({ ...columns, action, eventId: `raw-event-${index}`, occurredAt: at(index) }),
);

/** The published recipe of `accessChangeDeliveryId()`, computed apart from the reader. */
function deliveryId(row: AuditContractRow): string {
	const material = JSON.stringify([
		"rolebook/access-change/v1",
		"project",
		row.tenantId,
		row.resourceId,
		row.eventId,
	]);
	return `evt_${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 32)}`;
}

const EMOJI = "\u{1F600}";

type Run = (fixture: AuditReaderFixture) => Promise<void>;
const cases: Readonly<Record<string, Run>> = {
	"orders by time, then resource ID, then event ID, by UTF-8 bytes, both ways": async ({
		reader,
		insert,
	}) => {
		await insert(SHUFFLED);
		for (const order of ORDERS) {
			const page = await reader.read(request({ order }));
			assert.deepEqual(positions(page), inOrder(order, ORDERED.map(keyOf)), order);
			assert.equal(page.exhausted, true);
			assert.equal(page.next, null);
		}
	},
	"resumes strictly after every position, inside ties too": async ({ reader, insert }) => {
		await insert(SHUFFLED);
		for (const order of ORDERS) {
			const expected = inOrder(order, ORDERED.map(keyOf));
			for (const [index, after] of expected.entries()) {
				const rest = expected.slice(index + 1);
				const all = await reader.read(request({ order, after }));
				assert.deepEqual(positions(all), rest, `${order} after ${index}`);
				assert.equal(all.exhausted, true);
				const one = await reader.read(request({ order, after, limit: 1 }));
				assert.deepEqual(positions(one), rest.slice(0, 1), `${order} one after ${index}`);
				assert.equal(one.exhausted, rest.length <= 1);
			}
			// A position whose row is gone, or never was, is still a place in the order.
			const between = { occurredAt: at(2), resourceId: "project_a", eventId: "event_11" };
			const from = ORDERED.findIndex((row) => row.eventId === "event_2");
			assert.deepEqual(
				positions(await reader.read(request({ order, after: between }))),
				inOrder(order, (order === "asc" ? ORDERED.slice(from) : ORDERED.slice(0, from)).map(keyOf)),
			);
		}
	},
	"pages of every size return each row once and know the last page": async ({ reader, insert }) => {
		await insert(SHUFFLED);
		for (const order of ORDERS)
			for (const limit of [1, 2, 3, 5, 9, 10, 11]) {
				const { found, pages } = await walk(reader, request({ order, limit }), 20);
				assert.deepEqual(found, inOrder(order, ORDERED.map(keyOf)), `${order} by ${limit}`);
				assert.equal(pages.length, Math.ceil(ORDERED.length / limit));
				// Without a filter nothing is skipped, so `next` is the last row returned.
				for (const page of pages)
					if (!page.exhausted) assert.deepEqual(page.next, page.rows.at(-1)?.position);
			}
	},
	"cuts the sorted stream at the scan cap, never before ties are sorted": async ({
		reader,
		insert,
	}) => {
		await insert(SHUFFLED);
		for (const order of ORDERS) {
			const expected = inOrder(order, ORDERED.map(keyOf));
			for (const scanLimit of [1, 2, 3, 4, 7]) {
				const first = await reader.read(request({ order, scanLimit }));
				assert.deepEqual(positions(first), expected.slice(0, scanLimit), `${order} ${scanLimit}`);
				assert.equal(first.exhausted, false);
				assert.deepEqual(first.next, expected[scanLimit - 1]);
				const { found } = await walk(reader, request({ order, scanLimit }), 20);
				assert.deepEqual(found, expected, `${order} capped at ${scanLimit}`);
			}
			const exact = await reader.read(request({ order, scanLimit: ORDERED.length }));
			assert.equal(exact.exhausted, true);
		}
	},
	"filters by exact resource ID": async ({ reader, insert }) => {
		await insert(SHUFFLED);
		for (const order of ORDERS)
			for (const resourceId of ["project_a", "project_b", "project_B", `project_${EMOJI}`]) {
				const expected = ORDERED.filter((row) => row.resourceId === resourceId).map(keyOf);
				const { found } = await walk(reader, request({ order, resourceId, limit: 2 }), 20);
				assert.deepEqual(found, inOrder(order, expected), `${order} ${resourceId}`);
			}
		for (const resourceId of ["project_A", "project", "project_a ", "absent"]) {
			const { found } = await walk(reader, request({ resourceId }), 20);
			assert.deepEqual(found, [], JSON.stringify(resourceId));
		}
	},
	"a filtered read under the scan cap may return short or empty pages, never a gap": async ({
		reader,
		insert,
	}) => {
		const busy = Array.from({ length: 24 }, (_, index) =>
			auditContractRow({
				occurredAt: at(Math.floor(index / 5)),
				resourceId: index % 11 === 7 ? "quiet" : `busy_${index % 3}`,
				eventId: `event_${String(index).padStart(2, "0")}`,
			}),
		);
		await insert(busy);
		for (const order of ORDERS)
			for (const scanLimit of [1, 2, 4]) {
				const input = request({ order, resourceId: "quiet", scanLimit });
				const { found } = await walk(reader, input, busy.length + 2);
				assert.deepEqual(
					found.map((position) => position.eventId),
					inOrder(order, ["event_07", "event_18"]),
					`${order} ${scanLimit}`,
				);
			}
	},
	"includes the start of the range, excludes its end, and compares every digit": async ({
		reader,
		insert,
	}) => {
		const rows = [at(1), at(2), at(3)].map((occurredAt, index) =>
			auditContractRow({ occurredAt, eventId: `event_${index + 1}` }),
		);
		await insert(rows);
		const ranges: readonly (readonly [string, string, readonly number[]])[] = [
			[at(1), at(3), [1, 2]],
			[at(1), at(1), []],
			[at(3), at(1), []],
			["2026-01-02T03:00:02Z", "2026-01-02T03:00:04Z", [2, 3]],
			["2026-01-02T08:30:01+05:30", "2026-01-01T22:00:03-05:00", [1, 2]],
			// A bound finer than any store keeps still falls on the right side of a stored instant.
			["2026-01-02T03:00:01.0000001Z", "2026-01-02T03:00:03.0000001Z", [2, 3]],
			["2026-01-02T03:00:00.9999999Z", "2026-01-02T03:00:02.9999999Z", [1, 2]],
			["2026-01-02T03:00:01.000Z", "2026-01-02T03:00:02.000001Z", [1, 2]],
		];
		for (const [from, to, expected] of ranges)
			for (const order of ORDERS) {
				const page = await reader.read(request({ order, range: { from, to } }));
				assert.deepEqual(
					positions(page).map((position) => position.eventId),
					inOrder(
						order,
						expected.map((index) => `event_${index}`),
					),
					`${from} to ${to} ${order}`,
				);
			}
	},
	"returns only the exact tenant": async ({ reader, insert }) => {
		const tenants = [TENANT, "TENANT_A", OTHER_TENANT, "caf\u00e9", "cafe\u0301"];
		await insert(tenants.map((tenantId) => auditContractRow({ tenantId })));
		for (const tenantId of tenants) {
			const page = await reader.read(request({ tenantId }));
			assert.deepEqual(
				page.rows.map((row) => row.event.tenantId),
				[tenantId],
			);
		}
		// The same ID in another case, form or padding names another tenant, which has no rows.
		for (const tenantId of ["Tenant_A", "tenant_a ", " tenant_a", "CAF\u00c9", "tenant"]) {
			const page = await reader.read(request({ tenantId }));
			assert.deepEqual(page, { rows: [], next: null, exhausted: true }, JSON.stringify(tenantId));
		}
	},
	"projects all 11 actions to exactly their allowed fields": async ({ reader, insert }) => {
		assert.equal(ACTIONS.length, 11);
		await insert(ACTION_ROWS);
		const page = await reader.read(request());
		assert.equal(page.rows.length, 11);
		for (const [index, [action, , optional]] of ACTIONS.entries()) {
			const row = ACTION_ROWS[index] as AuditContractRow;
			const { event } = page.rows[index] as AuditReadPage["rows"][number];
			assert.deepEqual(Object.keys(event).sort(), [...REQUIRED_KEYS, ...optional].sort(), action);
			assert.deepEqual(
				event,
				{
					id: deliveryId(row),
					tenantId: TENANT,
					resourceType: "project",
					resourceId: "project_1",
					actor: { type: "user", id: "owner" },
					action,
					...(row.subjectId === null ? {} : { subject: { type: "user", id: row.subjectId } }),
					...(row.invitationId === null ? {} : { invitationId: row.invitationId }),
					...(row.fromTenantId === null ? {} : { fromTenantId: row.fromTenantId }),
					...(row.toTenantId === null ? {} : { toTenantId: row.toTenantId }),
					occurredAt: row.occurredAt,
				},
				action,
			);
		}
		assert.equal(new Set(page.rows.map((row) => row.event.id)).size, 11);
	},
	"releases no secret, no other column and no stored event ID": async ({ reader, insert }) => {
		await insert(ACTION_ROWS);
		const page = await reader.read(request({ limit: 10 }));
		const serialized = JSON.stringify(page);
		for (const secret of ["secret", "someone@example.test", "rbk1_"])
			assert.equal(serialized.includes(secret), false, secret);
		for (const row of page.rows) {
			assert.deepEqual(Object.keys(row).sort(), ["event", "otherTenantIds", "position"]);
			assert.deepEqual(Object.keys(row.position).sort(), ["eventId", "occurredAt", "resourceId"]);
		}
		// Positions need the stored event ID; the events a caller releases must not hold it.
		assert.equal(JSON.stringify(page.rows.map((row) => row.event)).includes("raw-event-"), false);
	},
	"reads rows without a delivery position or an incarnation": async ({ reader, insert }) => {
		const rows = ACTION_ROWS.map((row, index) => ({
			...row,
			hasDeliveryPosition: index % 2 === 1,
			incarnationId: index % 3 === 0 ? null : row.incarnationId,
			source: null,
			planDigest: null,
			lineageDirect: null,
			lineageWitness: null,
		}));
		await insert(rows);
		const page = await reader.read(request());
		assert.deepEqual(
			page.rows.map((row) => row.event.action),
			ACTIONS.map(([action]) => action),
		);
	},
	"names the other tenant of a move beside the event": async ({ reader, insert }) => {
		const sides = [
			[TENANT, OTHER_TENANT, [OTHER_TENANT]],
			[OTHER_TENANT, TENANT, [OTHER_TENANT]],
			[TENANT, TENANT, []],
			["tenant_c", OTHER_TENANT, ["tenant_c", OTHER_TENANT]],
			[OTHER_TENANT, OTHER_TENANT, [OTHER_TENANT]],
			["TENANT_A", TENANT, ["TENANT_A"]],
		] as const;
		await insert([
			...sides.map(([fromTenantId, toTenantId], index) =>
				auditContractRow({
					...NO_SUBJECT,
					action: "resource.moved",
					fromTenantId,
					toTenantId,
					eventId: `move_${index}`,
					occurredAt: at(index),
				}),
			),
			auditContractRow({ eventId: "grant", occurredAt: at(20) }),
		]);
		const page = await reader.read(request());
		assert.deepEqual(
			page.rows.map((row) => row.otherTenantIds),
			[...sides.map(([, , others]) => others), []],
		);
	},
	"one row that does not decode fails the page it is on, and only that page": async ({
		reader,
		insert,
	}) => {
		const move = { ...NO_SUBJECT, action: "resource.moved" };
		const broken: readonly (readonly [string, Partial<AuditContractRow>])[] = [
			["an unknown action", { action: "member.secret" }],
			["an empty actor", { actorId: "" }],
			["a long actor", { actorId: "a".repeat(129) }],
			["half a subject", { subjectId: null }],
			["the other half", { subjectType: null }],
			["an empty invitation ID", { invitationId: "" }],
			["a member who left as someone else", { action: "member.left" }],
			["a move without its destination", { ...move, fromTenantId: TENANT }],
			["a move without its origin", { ...move, toTenantId: TENANT }],
			["a long tenant in a move", { ...move, ...MOVED, toTenantId: "t".repeat(129) }],
			["a long event ID", { eventId: "e".repeat(257) }],
		];
		// Each broken row has its own hour, with a good row on either side.
		await insert(
			broken.flatMap(([, columns], index) =>
				[0, 1, 2].map((second) => ({
					...auditContractRow({ resourceId: "project_1", eventId: `event_${index}_${second}` }),
					...(second === 1 ? columns : {}),
					occurredAt: at(second).replace("T03", `T${String(index).padStart(2, "0")}`),
				})),
			),
		);
		for (const [index, [name]] of broken.entries()) {
			const hour = `2026-01-02T${String(index).padStart(2, "0")}`;
			const range = { from: `${hour}:00:00Z`, to: `${hour}:59:59Z` };
			for (const order of ORDERS) {
				await refuses(reader.read(request({ range, order })), "INVALID_AUDIT_ROW", name);
				// A page that ends before the row is good. The next one meets the row and fails.
				const first = await reader.read(request({ range, order, limit: 1 }));
				assert.equal(first.rows.length, 1, name);
				assert.ok(first.next, name);
				const next = request({ range, order, limit: 1, after: first.next });
				await refuses(reader.read(next), "INVALID_AUDIT_ROW", name);
			}
		}
	},
	"a resource ID over 128 UTF-16 units fails the page": async ({ reader, insert }) => {
		// 65 emoji are 65 code points, which the connector protocol admits, but 130 UTF-16 units.
		const lengths: readonly (readonly [string, boolean])[] = [
			["r".repeat(128), true],
			[EMOJI.repeat(64), true],
			["r".repeat(129), false],
			[EMOJI.repeat(65), false],
		];
		await insert(
			lengths.map(([resourceId], index) =>
				auditContractRow({ resourceId, occurredAt: at(index * 10) }),
			),
		);
		for (const [index, [resourceId, readable]] of lengths.entries()) {
			const input = request({ range: { from: at(index * 10), to: at(index * 10 + 1) } });
			if (readable) {
				const page = await reader.read(input);
				assert.equal(page.rows[0]?.event.resourceId, resourceId);
			} else await refuses(reader.read(input), "INVALID_AUDIT_ROW", `ID ${index}`);
		}
		await refuses(reader.read(request()), "INVALID_AUDIT_ROW", "all four");
		// The row belongs to another resource, so it cannot take this resource's history with it.
		const { found } = await walk(reader, request({ resourceId: "r".repeat(128) }), 6);
		assert.equal(found.length, 1);
	},
	"refuses a request it cannot answer": async ({ reader, insert }) => {
		await insert(ORDERED);
		const position = keyOf(ORDERED[3] as AuditContractRow);
		const invalid: readonly (readonly [string, Partial<AuditReadRequest>])[] = [
			["another resource type", { resourceType: "document" }],
			["an empty tenant", { tenantId: "" }],
			["a long resource ID", { resourceId: EMOJI.repeat(65) }],
			["no limit", { limit: 0 }],
			["no scan", { scanLimit: 0 }],
			["a bound without an offset", { range: { ...DAY, from: "2026-01-02T00:00:00" } }],
			["a date that does not exist", { range: { ...DAY, to: "2026-02-30T00:00:00Z" } }],
			["a position in milliseconds", { after: { ...position, occurredAt: at(2, "000") } }],
			["a position without an event", { after: { ...position, eventId: "" } }],
		];
		for (const [name, values] of invalid)
			await refuses(reader.read(request(values)), "INVALID_REQUEST", name);
	},
};

const microseconds: Run = async ({ reader, insert }) => {
	const fractions = ["122999", "123000", "123001", "123456", "123457", "123999", "124000"];
	const rows = fractions.map((fraction, index) =>
		// The event IDs run against the time, so an order by truncated instants shows.
		auditContractRow({ occurredAt: at(5, fraction), eventId: `event_${9 - index}` }),
	);
	await insert(rows);
	for (const order of ORDERS) {
		const expected = inOrder(order, rows.map(keyOf));
		const page = await reader.read(request({ order }));
		assert.deepEqual(positions(page), expected);
		assert.deepEqual(
			page.rows.map((row) => row.event.occurredAt),
			expected.map((position) => position.occurredAt),
		);
		const { found } = await walk(reader, request({ order, limit: 1 }), 10);
		assert.deepEqual(found, expected);
	}
	const page = await reader.read(
		request({ range: { from: at(5, "123001"), to: at(5, "123457") } }),
	);
	assert.deepEqual(
		page.rows.map((row) => row.event.occurredAt),
		[at(5, "123001"), at(5, "123456")],
	);
};

const milliseconds: Run = async ({ reader, insert }) => {
	const rows = ["122000", "123000", "124000"].map((fraction, index) =>
		auditContractRow({ occurredAt: at(5, fraction), eventId: `event_${9 - index}` }),
	);
	await insert(rows);
	const { found } = await walk(reader, request({ limit: 1 }), 5);
	assert.deepEqual(found, rows.map(keyOf));
	// A bound between two stored milliseconds is not rounded onto either of them.
	const page = await reader.read(
		request({ range: { from: at(5, "122001"), to: at(5, "123001") } }),
	);
	assert.deepEqual(positions(page), [keyOf(rows[1] as AuditContractRow)]);
};

/** The cases, each on fresh storage; register them with the suite's own test runner. */
export function auditReaderContract(factory: AuditReaderFactory): readonly AuditReaderCase[] {
	const all: Readonly<Record<string, Run>> = {
		...cases,
		...(factory.precision === "microsecond"
			? { "keeps microseconds in positions, order and range": microseconds }
			: { "keeps milliseconds in positions, order and range": milliseconds }),
	};
	return Object.entries(all).map(([name, run]) => ({
		name,
		async run() {
			const fixture = await factory.create();
			try {
				await run(fixture);
			} finally {
				await fixture.close?.();
			}
		},
	}));
}
