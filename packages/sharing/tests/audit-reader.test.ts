import { describe, expect, spyOn, test } from "bun:test";
import {
	accessChangeDeliveryId,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
} from "../src/index.js";
import {
	type AuditReadRequest,
	type AuditRowScan,
	getStaticTransactionRuntime,
	getVersionedTransactionRuntime,
	isSharingAuditReadError,
	isUnsupportedAuditStore,
	registerSharingAuditReader,
	SharingAuditReadError,
	sharingAuditReader,
	type StoredAuditRow,
	unsupportedAuditStore,
} from "../src/internal/transaction-runtime.js";
import { contractPolicy, createPolicyLab, invitationKey } from "./policy-harness.js";

// The behavior every reader shares is specified by the contract in
// packages/sharing-testkit/runner/audit-reader.ts. These tests cover what a well-behaved row source
// cannot show: the registry, the request a source receives, and a source that breaks its contract.

const instant = "2026-01-02T03:04:05.123456Z";

function row(values: Partial<StoredAuditRow> = {}): StoredAuditRow {
	return {
		tenantId: "tenant_a",
		resourceId: "project_1",
		eventId: "event_1",
		occurredAt: instant,
		actorType: "user",
		actorId: "owner",
		action: "resource.deleted",
		subjectType: null,
		subjectId: null,
		invitationId: null,
		fromTenantId: null,
		toTenantId: null,
		...values,
	};
}

const request: AuditReadRequest = {
	tenantId: "tenant_a",
	resourceType: "project",
	range: { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" },
	order: "asc",
	limit: 2,
};

/** A reader whose scan answers `scanned`, whatever that is; no rows when it is left out. */
function lab(...scanned: readonly [rows?: unknown]) {
	const rows = scanned.length === 0 ? [] : scanned[0];
	const adapter = {};
	const seen: AuditRowScan[] = [];
	registerSharingAuditReader(adapter, {
		resourceType: "project",
		async scan(input) {
			seen.push(input);
			return rows as readonly StoredAuditRow[];
		},
	});
	const reader = sharingAuditReader(adapter);
	if (!reader) throw new Error("No reader");
	const read = (values: Partial<AuditReadRequest> = {}) => reader.read({ ...request, ...values });
	const code = async (values: Partial<AuditReadRequest> = {}) => {
		const error = await read(values).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		return error instanceof SharingAuditReadError ? error.code : error;
	};
	return { adapter, reader, seen, read, code };
}

describe("registration", () => {
	test("a reader belongs to exactly the adapter object it was registered for, once", () => {
		const { adapter, reader } = lab();
		expect(reader.resourceType).toBe("project");
		expect(Object.isFrozen(reader)).toBe(true);
		for (const other of [{ ...adapter }, Object.create(adapter), reader, null, undefined, "x"])
			expect(sharingAuditReader(other)).toBeUndefined();
		expect(() =>
			registerSharingAuditReader(adapter, { resourceType: "project", scan: async () => [] }),
		).toThrow(TypeError);
	});

	test("refuses a source without a usable type or scan, and registers nothing", () => {
		const scan = async () => [];
		const adapter = {};
		for (const source of [
			{ scan },
			{ resourceType: "", scan },
			{ resourceType: 1, scan },
			{ resourceType: "p".repeat(129), scan },
			{ resourceType: "\u{1F600}".repeat(65), scan },
			{ resourceType: "\ud800", scan },
			{ resourceType: "project" },
			{ resourceType: "project", scan: null },
			{ resourceType: "project", scan: {} },
			{ resourceType: "project", scan, precision: "second" },
			{ resourceType: "project", scan, precision: null },
			null,
		])
			expect(() => registerSharingAuditReader(adapter, source as never)).toThrow(TypeError);
		expect(sharingAuditReader(adapter)).toBeUndefined();
		// Lookup answers only for objects, so nothing else may be registered.
		for (const target of [null, undefined, "adapter", () => undefined])
			expect(() =>
				registerSharingAuditReader(target as never, { resourceType: "project", scan }),
			).toThrow(TypeError);
		registerSharingAuditReader(adapter, { resourceType: "p".repeat(128), scan });
		expect(sharingAuditReader(adapter)?.resourceType).toBe("p".repeat(128));
	});

	test("reads the type and the scan once, and keeps the scan's own receiver", async () => {
		const adapter = {};
		const reads: string[] = [];
		const source = {
			rows: [row()],
			get resourceType() {
				reads.push("resourceType");
				return "project";
			},
			get precision() {
				reads.push("precision");
				return "microsecond" as const;
			},
			get scan() {
				reads.push("scan");
				return async function (this: { rows: readonly StoredAuditRow[] }) {
					return this.rows;
				};
			},
		};
		registerSharingAuditReader(adapter, source);
		const reader = sharingAuditReader(adapter);
		for (let index = 0; index < 2; index += 1)
			expect((await reader?.read(request))?.rows).toHaveLength(1);
		expect(reads.sort()).toEqual(["precision", "resourceType", "scan"]);
	});

	test("the memory adapter has none", () => {
		expect(sharingAuditReader(createMemorySharingAdapter())).toBeUndefined();
	});

	test("a caller finds it through a fixed or a versioned Sharing instance", async () => {
		const source = { resourceType: "project", scan: async () => [] };
		const versioned = await createPolicyLab();
		registerSharingAuditReader(versioned.adapter, source);
		const { definitionResources } = getVersionedTransactionRuntime(versioned.sharing);
		expect(sharingAuditReader(definitionResources.project?.adapter)).toBeDefined();

		const adapter = createMemorySharingAdapter();
		registerSharingAuditReader(adapter, source);
		const fixed = createSharing({
			definition: defineSharing({
				policy: contractPolicy("contract-v1"),
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter,
					},
				},
			}),
			identity: {
				resolvePrincipal: async () => undefined as never,
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
		});
		const resources = getStaticTransactionRuntime(fixed)?.access.resources;
		expect(sharingAuditReader(resources?.project?.adapter)).toBe(sharingAuditReader(adapter));
		expect(sharingAuditReader(adapter)).toBeDefined();
	});
});

describe("the request a source receives", () => {
	test("is checked, frozen and exact to the microsecond in UTC", async () => {
		const { seen, read } = lab();
		const after = { occurredAt: instant, resourceId: "project_1", eventId: "event_1" };
		await read({
			range: { from: "2026-01-01T01:30:00.1234560+01:30", to: "2026-01-31T19:00:00.9999991-05:00" },
			resourceId: "project_1",
			after,
		});
		expect(seen).toEqual([
			{
				tenantId: "tenant_a",
				from: "2026-01-01T00:00:00.123456Z",
				// Finer digits round up, which selects the same stored microseconds.
				to: "2026-02-01T00:00:01.000000Z",
				order: "asc",
				resourceId: "project_1",
				after,
				limit: 2,
			},
		]);
		expect(Object.isFrozen(seen[0])).toBe(true);
	});

	test("never reaches the source when it is not valid", async () => {
		const { seen, reader, code } = lab();
		const position = { occurredAt: instant, resourceId: "project_1", eventId: "event_1" };
		const bound = (from: string) => ({ range: { ...request.range, from } });
		const invalid: readonly Record<string, unknown>[] = [
			{ tenantId: "" },
			{ tenantId: "\ud800" },
			{ tenantId: "t".repeat(129) },
			{ tenantId: 1 },
			{ resourceType: "Project" },
			{ resourceId: "" },
			{ resourceId: null },
			{ order: "newest" },
			{ limit: 0 },
			{ limit: 1.5 },
			{ limit: "2" },
			{ limit: Number.POSITIVE_INFINITY },
			{ range: undefined },
			// A key the reader does not know could be a filter the caller relies on.
			{ actions: ["member.granted"] },
			{ actions: undefined },
			{ scanLimit: 500 },
			{ range: { ...request.range, timeZone: "UTC" } },
			{ after: { ...position, id: "evt_1" } },
			{ after: null },
			{ after: { ...position, occurredAt: "2026-01-02T03:04:05.123Z" } },
			{ after: { ...position, occurredAt: "2026-02-30T03:04:05.123456Z" } },
			{ after: { ...position, resourceId: "r".repeat(129) } },
			{ after: { ...position, eventId: "e".repeat(257) } },
			{ after: { ...position, eventId: "\udc00" } },
			bound("2026-01-01"),
			bound("2026-01-01T00:00:00"),
			bound("2026-01-01T00:00Z"),
			bound("2026-01-01T24:00:00Z"),
			bound("2026-01-01T00:00:60Z"),
			bound("2026-02-29T00:00:00Z"),
			bound("2026-01-01T00:00:00+24:00"),
			bound("2026-01-01T00:00:00+01:60"),
			bound("2026-01-01T00:00:00.Z"),
			bound("2026-01-01T00:00:00Z\n"),
			// Real instants, but outside the years a position can name.
			bound("0001-01-01T00:00:00+00:01"),
			bound("9999-12-31T23:59:59.9999999Z"),
		];
		for (const values of invalid)
			expect([values, await code(values as Partial<AuditReadRequest>)]).toEqual([
				values,
				"INVALID_REQUEST",
			]);
		for (const input of [undefined, null, [], "request"])
			await expect(reader.read(input as never)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
		expect(seen).toEqual([]);
	});
});

describe("a request the reader refuses unread", () => {
	const after = { occurredAt: instant, resourceId: "project_1", eventId: "event_1" };

	test("a proxy, which could hide its own filter", async () => {
		const filtered = { ...request, resourceId: "project_1", after };
		const hiding = (key: string): ProxyHandler<typeof filtered> => ({
			ownKeys: (target) => Reflect.ownKeys(target).filter((own) => own !== key),
		});
		const { seen, reader } = lab([row()]);
		for (const input of [
			new Proxy(filtered, {}),
			new Proxy(filtered, hiding("resourceId")),
			new Proxy(filtered, hiding("after")),
			{ ...filtered, range: new Proxy(request.range, {}) },
			{ ...filtered, after: new Proxy(after, {}) },
		])
			await expect(reader.read(input)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
		expect(seen).toEqual([]);
	});

	test("a limit with no room for the extra row", async () => {
		const { seen, code, read } = lab();
		expect(await code({ limit: Number.MAX_SAFE_INTEGER })).toBe("INVALID_REQUEST");
		expect(seen).toEqual([]);
		await read({ limit: Number.MAX_SAFE_INTEGER - 1 });
		expect(seen).toHaveLength(1);
	});

	test("a position outside the request's own range", async () => {
		const { seen, code, read } = lab();
		const at = (occurredAt: string) => ({ after: { ...after, occurredAt } });
		for (const order of ["asc", "desc"] as const) {
			for (const occurredAt of [
				"2025-12-31T23:59:59.999999Z",
				"2026-02-01T00:00:00.000000Z",
				"2026-02-01T00:00:00.000001Z",
			])
				expect(await code({ order, ...at(occurredAt) })).toBe("INVALID_REQUEST");
			// No page of an empty range has a position.
			const range = { from: instant, to: instant };
			expect(await code({ order, range, after })).toBe("INVALID_REQUEST");
		}
		expect(seen).toEqual([]);
		await read(at("2026-01-01T00:00:00.000000Z"));
		await read(at("2026-01-31T23:59:59.999999Z"));
		expect(seen).toHaveLength(2);
	});

	test("a position of another resource than the one it filters by", async () => {
		const { seen, code, read } = lab();
		for (const order of ["asc", "desc"] as const)
			for (const resourceId of ["project_0", "project_2", "PROJECT_1", "project_1 "])
				expect(await code({ order, resourceId, after })).toBe("INVALID_REQUEST");
		// One name in two normalization forms is two resources.
		const composed = { ...after, resourceId: "caf\u00e9" };
		expect(await code({ resourceId: "cafe\u0301", after: composed })).toBe("INVALID_REQUEST");
		expect(seen).toEqual([]);
		await read({ resourceId: "project_1", after });
		await read({ after });
		expect(seen).toHaveLength(2);
	});

	test("a position finer than a store of milliseconds, whose rows cannot be finer either", async () => {
		const adapter = {};
		const coarse = "2026-01-02T03:04:05.123000Z";
		let rows = [row({ occurredAt: coarse })];
		registerSharingAuditReader(adapter, {
			resourceType: "project",
			precision: "millisecond",
			scan: async () => rows,
		});
		const reader = sharingAuditReader(adapter);
		const read = (values: Partial<AuditReadRequest>) => reader?.read({ ...request, ...values });
		await expect(read({ after })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
		const page = await read({ after: { ...after, occurredAt: coarse, eventId: "event_0" } });
		expect(page?.rows).toHaveLength(1);
		// Its position could not be read from again.
		rows = [row()];
		await expect(read({})).rejects.toMatchObject({ code: "READER_CONTRACT" });
	});
});

describe("a source that breaks its contract fails the page", () => {
	const cases: Readonly<Record<string, readonly StoredAuditRow[]>> = {
		"another tenant's row": [row({ tenantId: "Tenant_a" })],
		"a row before the range": [row({ occurredAt: "2025-12-31T23:59:59.999999Z" })],
		"a row at the end of the range": [row({ occurredAt: "2026-02-01T00:00:00.000000Z" })],
		"the same row twice": [row(), row()],
		"rows against the order": [row({ eventId: "event_2" }), row()],
		"more rows than the limit and one": [1, 2, 3, 4].map((n) => row({ eventId: `event_${n}` })),
	};
	for (const [name, rows] of Object.entries(cases))
		test(name, async () => expect(await lab(rows).code()).toBe("READER_CONTRACT"));

	test("the row it was told to continue from", async () => {
		const after = { occurredAt: instant, resourceId: "project_1", eventId: "event_1" };
		expect(await lab([row()]).code({ after })).toBe("READER_CONTRACT");
	});

	test("a row past the page, before it shows that the stream goes on", async () => {
		const second = { eventId: "event_2" };
		const foreign = row({ ...second, tenantId: "tenant_b" });
		const late = row({ ...second, occurredAt: "2026-02-01T00:00:00.000000Z" });
		const bad: readonly unknown[] = [
			foreign,
			row(),
			row({ eventId: "event_0" }),
			row({ resourceId: "project_0" }),
			row({ occurredAt: "2026-01-02T03:04:05.123455Z" }),
			late,
			// The key fits no position, but what it does tell is out of place.
			row({ resourceId: `a${"r".repeat(128)}` }),
			row({ eventId: `a${"e".repeat(256)}` }),
			{ ...late, eventId: null },
			null,
			"row",
			[],
			{ tenantId: "tenant_a" },
		];
		for (const next of bad)
			expect([next, await lab([row(), next]).code({ limit: 1 })]).toEqual([
				next,
				"READER_CONTRACT",
			]);
	});

	test("any row for an empty range, whether or not it decodes", async () => {
		const range = { from: instant, to: instant };
		for (const values of [{}, { occurredAt: null }, { occurredAt: "infinity" }, { actorId: "" }])
			expect(await lab([row(values)]).code({ range })).toBe("READER_CONTRACT");
		expect(await lab([]).read({ range })).toEqual({ rows: [], next: null, exhausted: true });
	});

	test("a proxied array, whatever length it reports", async () => {
		const rows = [row(), row({ tenantId: "tenant_b", eventId: "event_2" })];
		const reporting = (length: number) =>
			new Proxy(rows, {
				getOwnPropertyDescriptor: (target, key) =>
					key === "length"
						? { value: length, writable: true, enumerable: false, configurable: false }
						: Reflect.getOwnPropertyDescriptor(target, key),
				get: (target, key) => (key === "length" ? length : Reflect.get(target, key)),
			});
		for (const scanned of [new Proxy([row()], {}), ...[1, 0, -1, 0.5].map(reporting)])
			expect(await lab(scanned).code()).toBe("READER_CONTRACT");
	});

	test("a proxy in place of the scan's promise, without running its code", async () => {
		let traps = 0;
		const adapter = {};
		const hostile = new Proxy([row()], {
			get() {
				traps += 1;
				throw new Error("sentinel");
			},
		});
		registerSharingAuditReader(adapter, {
			resourceType: "project",
			scan: () => hostile as never,
		});
		await expect(sharingAuditReader(adapter)?.read(request)).rejects.toMatchObject({
			code: "READER_CONTRACT",
		});
		expect(traps).toBe(0);
	});

	test("a resource type that changes between reads", async () => {
		const answers = ["document", "project"];
		const changing = new Proxy(
			{ ...row(), resourceType: "project" },
			{
				getOwnPropertyDescriptor: (target, key) =>
					key === "resourceType"
						? { value: answers.shift(), writable: true, enumerable: true, configurable: true }
						: Reflect.getOwnPropertyDescriptor(target, key),
			},
		);
		expect(await lab([changing]).code()).toBe("READER_CONTRACT");
		expect(answers).toEqual(["project"]);
	});

	test("another resource's row under a filter, on the page or past it", async () => {
		const other = { resourceId: "project_2", eventId: "event_2" };
		const filter = { resourceId: "project_1" };
		for (const values of [
			other,
			{ ...other, resourceId: "PROJECT_1" },
			// Not even one that fits no position, or does not decode, is passed over.
			{ ...other, resourceId: "r".repeat(129) },
			{ ...other, resourceId: null },
			{ ...other, action: "member.secret" },
			{ ...other, occurredAt: null },
		]) {
			expect(await lab([row(values)]).code(filter)).toBe("READER_CONTRACT");
			expect(await lab([row(values), row()]).code(filter)).toBe("READER_CONTRACT");
			const past = lab([row(), row(values)]);
			expect(await past.code({ ...filter, limit: 1 })).toBe("READER_CONTRACT");
		}
	});

	test("but not a row past the page that only does not decode", async () => {
		for (const values of [
			{ eventId: "event_2", action: "member.secret" },
			{ eventId: "event_2", actorId: "" },
			{ eventId: "f".repeat(257) },
			{ eventId: null },
			{ resourceId: "r".repeat(129) },
			{ resourceId: null },
			{ occurredAt: null },
		]) {
			const page = await lab([row(), row(values)]).read({ limit: 1 });
			expect(page).toMatchObject({ exhausted: false, next: { eventId: "event_1" } });
			expect(page.rows).toHaveLength(1);
		}
	});

	test("anything but an array of plain rows, without a trace of what it threw", async () => {
		const secret = () => {
			throw new SharingAuditReadError("INVALID_REQUEST");
		};
		const getter = (column: string, get: () => unknown) =>
			Object.defineProperty({ ...row() }, column, { get, enumerable: true });
		const { toTenantId: _, ...short } = row();
		const slot = Object.defineProperty([row()], 0, { get: () => row() });
		const values = ["wanted", "other"];
		const bad: Readonly<Record<string, unknown>> = {
			nothing: undefined,
			null: null,
			"an array-like": { 0: row(), length: 1 },
			"an iterable": new Set([row()]),
			"a sparse array": new Array(1),
			"an accessor slot": slot,
			"a null row": [null],
			"a row that is a string": ["row"],
			"a row that is a function": [Object.assign(() => undefined, row())],
			"a missing column": [short],
			"inherited columns": [Object.create(row())],
			"a column that changes": [getter("resourceId", () => values.shift())],
			"a subject that throws": [getter("subjectId", secret)],
			"a payload accessor": [getter("actorId", () => "owner")],
			"a hostile row": [new Proxy({ ...row() }, { getOwnPropertyDescriptor: secret })],
			"a hostile array": new Proxy([row()], { getOwnPropertyDescriptor: secret }),
			"another resource type": [{ ...row(), resourceType: "document" }],
			"an unknown resource type": [{ ...row(), resourceType: null }],
			"a resource type accessor": [getter("resourceType", () => "project")],
		};
		for (const [name, scanned] of Object.entries(bad)) {
			const error = await lab(scanned)
				.read(name === "a column that changes" ? { resourceId: "wanted" } : {})
				.then(
					() => undefined,
					(reason: unknown) => reason,
				);
			expect([name, error instanceof SharingAuditReadError]).toEqual([name, true]);
			expect(error).toMatchObject({
				code: "READER_CONTRACT",
				message: "The audit row source broke its contract",
			});
			expect(Object.keys(error as Error).sort()).toEqual(["code", "name"]);
			expect((error as Error).cause).toBeUndefined();
		}
		expect(values).toEqual(["wanted", "other"]);
	});
});

describe("what a scan throws or rejects with", () => {
	/**
	 * What the caller receives, for a scan that throws `value` or rejects with it. It comes in a box,
	 * because a promise would read a `then` from the bare value.
	 */
	async function received(value: unknown, how: "throws" | "rejects") {
		const adapter = {};
		registerSharingAuditReader(adapter, {
			resourceType: "project",
			scan() {
				if (how === "throws") throw value;
				return Promise.reject(value);
			},
		});
		const reader = sharingAuditReader(adapter);
		if (!reader) throw new Error("No reader");
		return reader.read(request).then(
			() => ({ reason: "the read must fail" as unknown }),
			(reason: unknown) => ({ reason }),
		);
	}
	const ways = ["throws", "rejects"] as const;

	test("reaches the caller as the identical value", async () => {
		const values = [
			new Error("connection lost", { cause: "the network" }),
			Object.freeze(new Error("frozen")),
			Object.freeze({ code: "INVALID_REQUEST" }),
			"text",
			undefined,
			null,
		];
		for (const how of ways)
			for (const value of values)
				expect(Object.is((await received(value, how)).reason, value)).toBe(true);
	});

	test("is not read on the way", async () => {
		const reads: PropertyKey[] = [];
		const error = new Error("replaced below");
		for (const key of ["message", "code", "cause", "name", "stack"])
			Object.defineProperty(error, key, {
				get() {
					reads.push(key);
					throw new Error("read");
				},
			});
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		for (const how of ways)
			for (const value of [error, proxy])
				expect(Object.is((await received(value, how)).reason, value)).toBe(true);
		expect(reads).toEqual([]);
	});

	test("cannot speak with this module's codes", async () => {
		for (const how of ways)
			for (const code of ["INVALID_REQUEST", "INVALID_AUDIT_ROW", "READER_CONTRACT"] as const) {
				const borrowed = new SharingAuditReadError(code);
				const { reason: error } = await received(borrowed, how);
				expect(error).not.toBe(borrowed);
				expect(error).toBeInstanceOf(SharingAuditReadError);
				expect(error).toMatchObject({ code: "READER_CONTRACT" });
				expect((error as Error).cause).toBeUndefined();
			}
	});

	test("cannot disown an error of this module's class either", async () => {
		class Derived extends SharingAuditReadError {}
		const disowned = Object.setPrototypeOf(new SharingAuditReadError("INVALID_REQUEST"), null);
		for (const how of ways)
			for (const borrowed of [new Derived("INVALID_REQUEST"), disowned]) {
				const { reason: error } = await received(borrowed, how);
				expect(Object.is(error, borrowed)).toBe(false);
				expect(error).toMatchObject({ code: "READER_CONTRACT" });
			}
	});

	test("is this module's error only when its constructor ran, whatever it claims", async () => {
		const traps: string[] = [];
		const trapping = (target: object, own: ProxyHandler<object> = {}) =>
			new Proxy(
				target,
				new Proxy(own, {
					get(handler, trap) {
						traps.push(String(trap));
						return Reflect.get(handler, trap);
					},
				}),
			);
		const prototypes: object[] = [Object.prototype, SharingAuditReadError.prototype];
		const genuine = new SharingAuditReadError("INVALID_REQUEST");
		const claims: readonly unknown[] = [
			Object.create(SharingAuditReadError.prototype),
			Object.create(SharingAuditReadError.prototype, { code: { value: "INVALID_REQUEST" } }),
			trapping({}),
			trapping({}, { getPrototypeOf: () => prototypes.shift() ?? null }),
			trapping(genuine),
		];
		for (const how of ways)
			for (const claim of claims) {
				const { reason } = await received(claim, how);
				expect(Object.is(reason, claim)).toBe(true);
				expect(reason instanceof SharingAuditReadError).toBe(false);
				expect(isSharingAuditReadError(reason)).toBe(false);
			}
		expect(traps).toEqual([]);
		expect(prototypes).toHaveLength(2);
		for (const value of [undefined, null, "text", 1, Symbol("s"), () => undefined])
			expect(isSharingAuditReadError(value)).toBe(false);
		expect(isSharingAuditReadError(genuine) && genuine instanceof SharingAuditReadError).toBe(true);
	});

	test("keeps the mark of an unsupported store, which only the marked error itself has", async () => {
		const message = "The store is not UTF-8";
		for (const how of ways) {
			const error = new Error(message);
			expect(unsupportedAuditStore(error)).toBe(error);
			const { reason } = await received(error, how);
			expect(Object.is(reason, error)).toBe(true);
			expect(isUnsupportedAuditStore(reason)).toBe(true);
			expect(isSharingAuditReadError(reason)).toBe(false);
			// The mark is no property, so nothing that prints or copies the error shows it.
			expect(Reflect.ownKeys(error)).toEqual(Reflect.ownKeys(new Error(message)));
			for (const other of [
				new Error(message),
				// What an executor or a wrapper makes of it is another error.
				new Error(message, { cause: error }),
				Object.assign(new Error(message), error),
				Object.create(error),
				new Proxy(error, {}),
			]) {
				const { reason: unmarked } = await received(other, how);
				expect(Object.is(unmarked, other)).toBe(true);
				expect(isUnsupportedAuditStore(unmarked)).toBe(false);
			}
		}
	});

	test("can be asked for that mark whatever it is, without running its code", () => {
		const traps: string[] = [];
		const throwing = new Proxy(
			unsupportedAuditStore(new Error("marked")),
			new Proxy(
				{},
				{
					get(_, trap) {
						traps.push(String(trap));
						throw new Error("sentinel");
					},
				},
			),
		);
		const { proxy: revoked, revoke } = Proxy.revocable({}, {});
		revoke();
		const values = [
			throwing,
			revoked,
			"text",
			Symbol("s"),
			Symbol.for("s"),
			undefined,
			null,
			1,
			{},
		];
		expect(values.map((value) => isUnsupportedAuditStore(value))).toEqual(values.map(() => false));
		expect(traps).toEqual([]);
	});

	test("does not include what surrounds the call", async () => {
		const scan = async () => [row()];
		for (const key of ["call", "apply", "bind"])
			Object.defineProperty(scan, key, {
				get() {
					throw new Error("sentinel");
				},
			});
		const adapter = {};
		registerSharingAuditReader(adapter, { resourceType: "project", scan });
		expect((await sharingAuditReader(adapter)?.read(request))?.rows).toHaveLength(1);
	});

	test("does not include a failure after the scan has answered", async () => {
		for (const failure of [new Error("sentinel"), new SharingAuditReadError("INVALID_REQUEST")]) {
			const digest = spyOn(globalThis.crypto.subtle, "digest").mockRejectedValue(failure);
			try {
				const error = await lab([row()])
					.read()
					.catch((reason: unknown) => reason);
				expect(digest).toHaveBeenCalled();
				expect(Object.is(error, failure)).toBe(false);
				expect(error).toMatchObject({ code: "READER_CONTRACT" });
				expect((error as Error).cause).toBeUndefined();
				expect(JSON.stringify([error, (error as Error).message])).not.toContain("sentinel");
			} finally {
				digest.mockRestore();
			}
		}
	});
});

describe("instanceof the reader's error class", () => {
	class Derived extends SharingAuditReadError {}
	class Further extends Derived {}
	class Sibling extends SharingAuditReadError {}
	const classes = [SharingAuditReadError, Derived, Further, Sibling];
	const instanceOf = (value: unknown) => classes.map((type) => value instanceof type);

	test("tells subclasses from the base and from each other", () => {
		expect(instanceOf(new SharingAuditReadError("INVALID_REQUEST"))).toEqual([
			true,
			false,
			false,
			false,
		]);
		expect(instanceOf(new Derived("INVALID_REQUEST"))).toEqual([true, true, false, false]);
		expect(instanceOf(new Further("INVALID_REQUEST"))).toEqual([true, true, true, false]);
		expect(instanceOf(new Sibling("INVALID_REQUEST"))).toEqual([true, false, false, true]);
		expect(new Derived("INVALID_REQUEST") instanceof Error).toBe(true);
		for (const value of [Object.create(Derived.prototype), new Error("other"), null, "text"])
			expect(instanceOf(value)).toEqual([false, false, false, false]);
	});

	test("is false, and does not throw, without a class to ask about", () => {
		const { [Symbol.hasInstance]: unbound } = SharingAuditReadError;
		for (const receiver of [undefined, null, "text", {}, SharingAuditReadError.prototype])
			for (const value of [new Derived("INVALID_REQUEST"), new Error("other"), null])
				expect(Reflect.apply(unbound, receiver, [value])).toBe(false);
	});

	test("runs no code of the value, whatever its prototype has become", () => {
		const traps: string[] = [];
		const trapping = (target: object) =>
			new Proxy(
				target,
				new Proxy(
					{},
					{
						get(_, trap) {
							traps.push(String(trap));
							throw new Error("sentinel");
						},
					},
				),
			);
		const error = new SharingAuditReadError("INVALID_REQUEST");
		const derived = new Derived("INVALID_REQUEST");
		for (const own of [error, derived])
			for (const key of ["constructor", "code", "name", Symbol.toStringTag])
				Object.defineProperty(own, key, {
					get() {
						traps.push(String(key));
						throw new Error("sentinel");
					},
				});
		Object.setPrototypeOf(error, trapping({}));
		Object.setPrototypeOf(derived, trapping({}));
		const { proxy: revoked, revoke } = Proxy.revocable({}, {});
		revoke();
		const answers = [error, derived, trapping({}), trapping(derived), revoked].map((value) => [
			isSharingAuditReadError(value),
			...instanceOf(value),
		]);
		expect(traps).toEqual([]);
		expect(answers).toEqual([
			[true, true, false, false, false],
			[true, true, true, false, false],
			[false, false, false, false, false],
			[false, false, false, false, false],
			[false, false, false, false, false],
		]);
	});
});

describe("a page", () => {
	test("comes from one read of each column", async () => {
		const reads: PropertyKey[] = [];
		const columns = {
			...row({ subjectType: "user", subjectId: "viewer" }),
			resourceType: "project",
		};
		const counted = new Proxy(columns, {
			get: (_target, key) => {
				throw new Error(`plain read of ${String(key)}`);
			},
			getOwnPropertyDescriptor: (target, key) => {
				reads.push(key);
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		});
		const page = await lab([counted]).read({ resourceId: "project_1" });
		expect(page.rows[0]?.event.subject).toEqual({ type: "user", id: "viewer" });
		expect(reads.sort()).toEqual(Object.keys(columns).sort());
	});

	test("drops a column the projection does not name, and freezes what it releases", async () => {
		const extra = { ...row(), idempotencyKey: "secret", source: "secret" };
		const { rows } = await lab([extra]).read();
		expect(rows).toEqual([
			{
				position: { occurredAt: instant, resourceId: "project_1", eventId: "event_1" },
				event: {
					id: await accessChangeDeliveryId({
						resourceType: "project",
						tenantId: "tenant_a",
						resourceId: "project_1",
						auditEventId: "event_1",
					}),
					tenantId: "tenant_a",
					resourceType: "project",
					resourceId: "project_1",
					actor: { type: "user", id: "owner" },
					action: "resource.deleted",
					occurredAt: instant,
				},
				otherTenantIds: [],
			},
		]);
		expect(Object.isFrozen(rows)).toBe(true);
		expect(Object.isFrozen(rows[0]?.event)).toBe(true);
	});

	test("refuses instants and IDs a position cannot hold", async () => {
		for (const values of [
			{ occurredAt: null },
			{ occurredAt: new Date(instant) },
			{ occurredAt: "2026-01-02T03:04:05.123Z" },
			{ occurredAt: "infinity" },
			{ resourceId: "\ud83d" },
			{ eventId: null },
			{ actorType: 1 },
		])
			expect(await lab([row(values)]).code()).toBe("INVALID_AUDIT_ROW");
	});

	test("fails on the filtered resource's own unusable key", async () => {
		for (const values of [{ eventId: "e".repeat(257) }, { occurredAt: "infinity" }])
			expect(await lab([row(values)]).code({ resourceId: "project_1" })).toBe("INVALID_AUDIT_ROW");
	});

	test("goes on only when it is full, from its last row", async () => {
		const rows = [1, 2, 3].map((n) => row({ eventId: `event_${n}` }));
		const last = { occurredAt: instant, resourceId: "project_1", eventId: "event_2" };
		expect(await lab(rows).read()).toMatchObject({ next: last, exhausted: false });
		expect(await lab(rows.slice(0, 2)).read()).toMatchObject({ next: null, exhausted: true });
		expect(await lab([]).read()).toEqual({ rows: [], next: null, exhausted: true });
	});
});
