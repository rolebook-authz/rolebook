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

/** The PostgreSQL and SQLite stores name the kinds in the singular. */
const singular: Readonly<Record<string, string>> = {
	versions: "version",
	activations: "activation",
	audit: "audit",
	tenants: "tenant",
};
const sqlFormat: Format = {
	issue(cursor) {
		const { v, kind, payload } = open(cursor);
		return seal({ v, kind: singular[kind], payload });
	},
	accept(cursor) {
		const { v, kind, payload } = open(cursor);
		const plural = Object.keys(singular).find((name) => singular[name] === kind);
		return plural && seal({ v, kind: plural, payload });
	},
};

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

/** A store with this cursor format, and every cursor each list method issued and was given. */
function storesWith(format: Format) {
	const issued = new Set<string>();
	const given = new Map<ListMethod, Set<unknown>>(listMethods.map((name) => [name, new Set()]));
	const create = async () => {
		const memory = createMemoryPolicyStore();
		const translate = (cursor: unknown, method: ListMethod): string => {
			let accepted: string | undefined;
			try {
				if (typeof cursor === "string") accepted = format.accept(cursor, method);
			} catch {
				// It does not decode: refused below.
			}
			if (accepted === undefined)
				throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
			return accepted;
		};
		const store: PolicyStore = { ...memory };
		for (const method of listMethods)
			Object.assign(store, {
				async [method](input: { readonly limit: number; readonly cursor?: string }) {
					if (input.cursor !== undefined) given.get(method)?.add(input.cursor);
					const page = await memory[method]({
						...input,
						...(input.cursor === undefined ? {} : { cursor: translate(input.cursor, method) }),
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

describe("a custom store keeps its own cursor format", () => {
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

describe("a first-party store is given every malformed envelope", () => {
	for (const [name, format] of [
		["memory", memoryFormat],
		["SQL", sqlFormat],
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
						...Object.keys(envelope.payload).map((field) =>
							seal({ ...envelope, payload: { ...envelope.payload, [field]: null } }),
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
