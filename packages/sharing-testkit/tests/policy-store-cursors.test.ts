/** Which cursors `policyStoreContract` requires a store to refuse, by the format the store issues. */
import { describe, expect, test } from "bun:test";
import {
	createMemoryPolicyStore,
	MAX_OPAQUE_ID_LENGTH,
	MAX_POLICY_CURSOR_LENGTH,
	PolicyAdministrationError,
	type PolicyStore,
} from "@rolebook/sharing";
import { policyStoreContract } from "../src/index.js";

const listMethods = [
	"listVersions",
	"listActivations",
	"listAudit",
	"listTenantsWithCustomRoles",
] as const;
type ListMethod = (typeof listMethods)[number];

/** A cursor format, translated to and from the memory store's own. */
interface Format {
	/** From a cursor the memory store issued. */
	issue(cursor: string, method: ListMethod): string;
	/** To a cursor for the memory store, or `undefined` to refuse it. */
	accept(cursor: string, method: ListMethod): string | undefined;
}

const seal = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const open = (cursor: string) => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));

const memoryFormat: Format = { issue: (cursor) => cursor, accept: (cursor) => cursor };

/** One payload field in another encoding. `read` may throw on a value `write` does not return. */
interface FieldEncoding {
	write(value: any): unknown;
	read(value: any): unknown;
}
type FieldEncodings = Readonly<Record<string, FieldEncoding>>;

/** The version 1 envelope with other field encodings, accepting only values `write` returns. */
function encodedFormat(
	encodings: FieldEncodings,
	kinds?: Readonly<Record<string, string>>,
): Format {
	return {
		issue(cursor) {
			const { v, kind, payload } = open(cursor);
			for (const field of Object.keys(payload))
				if (encodings[field]) payload[field] = encodings[field].write(payload[field]);
			return seal({ v, kind: kinds ? kinds[kind] : kind, payload });
		},
		accept(cursor) {
			const { v, kind, payload } = open(cursor);
			for (const [field, value] of Object.entries(payload)) {
				const encoding = encodings[field];
				if (!encoding) continue;
				payload[field] = encoding.read(value);
				if (encoding.write(payload[field]) !== value) return undefined;
			}
			const accepted = kinds ? Object.keys(kinds).find((name) => kinds[name] === kind) : kind;
			return accepted && seal({ v, kind: accepted, payload });
		},
	};
}

/** Both instant fields in one encoding. The memory store holds one as text and one as a number. */
const instants = (write: (at: Date) => unknown, read: (value: any) => Date): FieldEncodings => ({
	createdAt: {
		write: (text) => write(new Date(text)),
		read: (value) => read(value).toISOString(),
	},
	occurredAt: {
		write: (time) => write(new Date(time)),
		read: (value) => read(value).getTime(),
	},
});

/** The PostgreSQL and SQLite stores name the kinds in the singular, and write instants as text. */
const singular = {
	versions: "version",
	activations: "activation",
	audit: "audit",
	tenants: "tenant",
};
const sqlFormat = encodedFormat(
	instants(
		(at) => at.toISOString(),
		(text) => new Date(text),
	),
	singular,
);

/** The PostgreSQL store's cursors for rows with a microsecond part. */
const microsecondFormat = encodedFormat(
	instants(
		(at) => at.toISOString().replace("Z", "501Z"),
		(text) => new Date(text.replace(/501Z$/, "Z")),
	),
	singular,
);

/** The first-party envelope in all but its version. */
const secondVersion: Format = {
	issue: (cursor) => seal({ ...open(cursor), v: 2 }),
	accept(cursor) {
		const envelope = open(cursor);
		return envelope.v === 2 ? seal({ ...envelope, v: 1 }) : undefined;
	},
};

/** The last tenant ID itself. Any tenant ID is a position, whether or not the store holds it. */
const bareTenantId: Format = {
	issue: (cursor, method) =>
		method === "listTenantsWithCustomRoles" ? open(cursor).payload.tenantId : cursor,
	accept(cursor, method) {
		if (method !== "listTenantsWithCustomRoles") return cursor;
		return cursor.length > 0 && cursor.length <= MAX_OPAQUE_ID_LENGTH
			? seal({ v: 1, kind: "tenants", payload: { tenantId: cursor } })
			: undefined;
	},
};

const invalidCursor = (): unknown =>
	new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");

/**
 * A store with this cursor format, and every cursor each list method issued and was given. `refusal`
 * makes the error for a cursor the format does not accept.
 */
function storesWith(format: Format, refusal: (populated: boolean) => unknown = invalidCursor) {
	const issued = new Set<string>();
	const given = new Map<ListMethod, Set<unknown>>(listMethods.map((name) => [name, new Set()]));
	const create = async () => {
		const memory = createMemoryPolicyStore();
		const translate = async (cursor: unknown, method: ListMethod): Promise<string> => {
			let accepted: string | undefined;
			try {
				if (typeof cursor === "string") accepted = format.accept(cursor, method);
			} catch {
				// It does not decode: refused below.
			}
			if (accepted === undefined)
				throw refusal((await memory.listVersions({ limit: 1 })).versions.length > 0);
			return accepted;
		};
		const store: PolicyStore = { ...memory };
		for (const method of listMethods)
			Object.assign(store, {
				async [method](input: { readonly limit: number; readonly cursor?: string }) {
					if (input.cursor !== undefined) given.get(method)?.add(input.cursor);
					const page = await memory[method]({
						...input,
						...(input.cursor === undefined
							? {}
							: { cursor: await translate(input.cursor, method) }),
					});
					if (page.nextCursor === undefined) return page;
					const nextCursor = format.issue(page.nextCursor, method);
					issued.add(nextCursor);
					return { ...page, nextCursor };
				},
			});
		return {
			store,
			setCounters: memory.setCounters.bind(memory),
			failNextAudit: memory.failNextAudit.bind(memory),
		};
	};
	const refusals = policyStoreContract({ create }).filter(({ name }) =>
		name.includes("refuses a cursor it did not issue"),
	);
	return { refusals, issued, given };
}

const universal = ["", "c".repeat(MAX_POLICY_CURSOR_LENGTH + 1), 42, null];

const now = new Date("2025-01-01T00:00:00.000Z");

/** Text values numbered in the order the store first issues them. */
function numbered(): FieldEncoding {
	const values: string[] = [];
	return {
		write(value) {
			if (!values.includes(value)) values.push(value);
			return values.indexOf(value);
		},
		read(value) {
			if (!Object.hasOwn(values, value)) throw new Error("unknown number");
			return values[value];
		},
	};
}

const prefixedInstants = instants(
	(at) => `ms:${at.getTime()}`,
	(text) => new Date(Number(text.slice(3))),
);
const sixZeroInstants = instants(
	(at) => at.toISOString().replace("Z", "000Z"),
	(text) => new Date(text.replace(/000Z$/, "Z")),
);
const secondInstants = instants(
	(at) => at.toISOString().replace(".000Z", "Z"),
	(text) => new Date(text),
);
const offsetInstants = instants(
	(at) => at.toISOString().replace("Z", "+00:00"),
	(text) => new Date(text),
);
const shiftedInstants = (shift: number) =>
	instants(
		(at) => at.getTime() + shift,
		(time) => new Date(time - shift),
	);

/** Version 1 envelopes no first-party store issues: the method, the field, its value, the encoding. */
const customEncodings: readonly (readonly [ListMethod, string, unknown, FieldEncodings])[] = [
	["listVersions", "createdAt", "ms:1735689600000", prefixedInstants],
	[
		"listVersions",
		"createdAt",
		"1735689600000",
		instants(
			(at) => String(at.getTime()),
			(text) => new Date(Number(text)),
		),
	],
	["listVersions", "createdAt", "2025-01-01T00:00:00.000+00:00", offsetInstants],
	["listVersions", "createdAt", "2025-01-01T00:00:00Z", secondInstants],
	["listVersions", "createdAt", "2025-01-01T00:00:00.000000Z", sixZeroInstants],
	["listVersions", "createdAt", now.getTime(), shiftedInstants(0)],
	[
		"listVersions",
		"digest",
		expect.stringMatching(/^SHA256:[AB]{64}$/),
		{
			digest: {
				write: (digest) => digest.toUpperCase(),
				read: (digest) => digest.toLowerCase(),
			},
		},
	],
	["listAudit", "occurredAt", "ms:1735689600000", prefixedInstants],
	[
		"listAudit",
		"occurredAt",
		1_735_689_600,
		instants(
			(at) => at.getTime() / 1000,
			(seconds) => new Date(seconds * 1000),
		),
	],
	["listAudit", "occurredAt", now.getTime() + 0.5, shiftedInstants(0.5)],
	[
		"listAudit",
		"occurredAt",
		now.getTime() + 8_640_000_000_000_000,
		shiftedInstants(8_640_000_000_000_000),
	],
	["listAudit", "occurredAt", "2025-01-01T00:00:00.000+00:00", offsetInstants],
	["listAudit", "occurredAt", "2025-01-01T00:00:00Z", secondInstants],
	["listAudit", "occurredAt", "2025-01-01T00:00:00.000000Z", sixZeroInstants],
	["listAudit", "id", 0, { id: numbered() }],
	["listActivations", "generation", 2, { generation: { write: Number, read: String } }],
	[
		"listActivations",
		"generation",
		"02",
		{ generation: { write: (value) => `0${value}`, read: (value) => value.slice(1) } },
	],
	["listTenantsWithCustomRoles", "tenantId", 0, { tenantId: numbered() }],
];

describe("a custom store keeps its own cursor format", () => {
	for (const [names, kinds] of [
		["memory", undefined],
		["SQL", singular],
	] as const)
		for (const [method, field, value, encodings] of customEncodings)
			test(`a version 1 ${method} envelope of the ${names} kind with ${field} ${typeof value === "object" ? "in upper case" : JSON.stringify(value)}`, async () => {
				const { refusals, issued, given } = storesWith(encodedFormat(encodings, kinds));
				await refusals.find(({ name }) => name.startsWith(`${method} `))?.run();
				const [first, ...refused] = given.get(method) ?? [];
				expect(issued).toContain(first as string);
				expect(open(first as string)).toMatchObject({ v: 1, payload: { [field]: value } });
				expect(refused).toEqual(universal);
			});

	test("a version 2 envelope", async () => {
		const { refusals, issued, given } = storesWith(secondVersion);
		expect(refusals).toHaveLength(listMethods.length);
		for (const contract of refusals) await contract.run();
		for (const cursors of given.values())
			expect([...cursors].filter((cursor) => !issued.has(cursor as string))).toEqual(universal);
	});

	test("a bare tenant ID", async () => {
		const { refusals, issued, given } = storesWith(bareTenantId);
		for (const contract of refusals) await contract.run();
		expect(issued).toContain("cursor-a");
		expect([...(given.get("listTenantsWithCustomRoles") ?? [])]).toEqual([
			"cursor-a",
			...universal,
		]);
	});
});

describe("the error for a refused cursor", () => {
	const run = (method: ListMethod, refusal: (populated: boolean) => unknown) =>
		storesWith(secondVersion, refusal)
			.refusals.find(({ name }) => name.startsWith(`${method} `))
			?.run();

	for (const [shape, malformed] of [
		["a bare string", () => "INVALID_CURSOR"],
		["an object that prints as the code", () => ({ toString: () => "INVALID_CURSOR" })],
		[
			"an Error named after the code",
			() => Object.assign(new Error(""), { name: "INVALID_CURSOR" }),
		],
		[
			"an Error with the code that is no RangeError",
			() => Object.assign(new Error("no"), { code: "INVALID_CURSOR" }),
		],
		["a RangeError without a code", () => new RangeError("INVALID_CURSOR")],
		[
			"a RangeError with another code",
			() => new PolicyAdministrationError("INVALID_LIMIT", "INVALID_CURSOR"),
		],
	] as const satisfies readonly (readonly [string, () => unknown])[])
		test(`${shape} fails the contract`, async () => {
			for (const method of listMethods) {
				await expect(run(method, malformed)).rejects.toThrow(`${method} on an empty store`);
				await expect(
					run(method, (populated) => (populated ? malformed() : invalidCursor())),
				).rejects.toThrow(`${method} on a populated store`);
			}
		});

	test("a custom RangeError with the code passes", async () => {
		for (const method of listMethods)
			await run(method, () =>
				Object.assign(new RangeError("bad cursor"), { code: "INVALID_CURSOR" }),
			);
	});
});

const malformedText = [
	"yesterday",
	"2025-01-01T00:00:00Z",
	"2025-01-01T00:00:00.000+00:00",
	now.getTime(),
];
const digestA = `sha256:${"aa".repeat(32)}`;
/** Malformed values each field of a first-party cursor must be tried with. */
const malformedFields: Readonly<Record<string, (issued: unknown) => readonly unknown[]>> = {
	createdAt: () => malformedText,
	occurredAt: (issued) =>
		typeof issued === "number"
			? [now.getTime() + 0.5, 8_640_000_000_000_001, now.toISOString()]
			: malformedText,
	digest: () => ["not-a-digest", digestA.toUpperCase(), digestA.slice(0, -1)],
	generation: () => ["01", "-1", "1.5", 2],
	id: () => [7],
	tenantId: () => ["t".repeat(MAX_OPAQUE_ID_LENGTH + 1), 7],
};

describe("a first-party store is given every malformed envelope", () => {
	for (const [name, format] of [
		["memory", memoryFormat],
		["SQL", sqlFormat],
		["PostgreSQL microsecond", microsecondFormat],
	] as const)
		test(`the ${name} store's cursors`, async () => {
			const { refusals, issued, given } = storesWith(format);
			for (const contract of refusals) await contract.run();
			for (const method of listMethods) {
				const [first, ...refused] = given.get(method) ?? [];
				expect(issued).toContain(first as string);
				const envelope = open(first as string);
				expect(refused).toEqual(
					expect.arrayContaining([
						...universal,
						"%%%",
						(first as string).slice(0, -4),
						seal({ ...envelope, v: 2 }),
						seal({ ...envelope, kind: "other" }),
						seal({ ...envelope, payload: {} }),
						...Object.entries(envelope.payload).flatMap(([field, value]) =>
							[null, ...(malformedFields[field]?.(value) ?? [])].map((malformed) =>
								seal({ ...envelope, payload: { ...envelope.payload, [field]: malformed } }),
							),
						),
					]),
				);
				expect(refused).not.toContain(first);
			}
		});

	test("a store that accepts one of them fails the contract", async () => {
		const { refusals } = storesWith({
			...memoryFormat,
			accept(cursor) {
				const envelope = open(cursor);
				return envelope.payload.generation === "01"
					? seal({ ...envelope, payload: { generation: "1" } })
					: cursor;
			},
		});
		const activations = refusals.find(({ name }) => name.startsWith("listActivations"));
		await expect(activations?.run()).rejects.toThrow("listActivations on an empty store");
	});
});
