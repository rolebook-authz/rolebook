import { expect, test } from "bun:test";
import { rowResource, nextResourceVersion, descriptorFromDrizzleTable } from "../src/index.js";
import { ormSchema } from "../src/internal/orm-schema.js";

test("row projection captures an allowlist and rejects malformed selected values without invoking getters", () => {
	const spec = {
		type: "doc",
		id: "id",
		ancestors: [{ type: "folder", id: "parent" }],
		attributes: { label: "title" },
	};
	const project = rowResource(spec);
	spec.attributes.label = "secret";
	const row = {
		id: "1",
		parent: "p",
		title: undefined,
		get secret(): never {
			throw Error();
		},
	};
	const snapshot = project(row);
	expect(snapshot).toEqual({
		ref: { type: "doc", id: "1" },
		ancestors: [{ type: "folder", id: "p" }],
		attributes: {},
	});
	expect(() =>
		project(
			new Proxy(row, {
				getPrototypeOf() {
					throw Error("trap");
				},
			}),
		),
	).toThrow("plain record");
	expect(() => project({ id: "1", parent: "p", title: { nested: new Proxy({}, {}) } })).toThrow(
		"data-only",
	);
	expect(() =>
		descriptorFromDrizzleTable(new Proxy({}, {}), {
			dialect: "sqlite",
			resourceType: "doc",
			sharingTablePrefix: "docs",
			tenantColumn: "tenant",
			idColumn: "id",
			resourceVersionColumn: "version",
		}),
	).toThrow("Proxy");
	expect(Object.isFrozen(snapshot.attributes)).toBe(true);
	for (const invalid of [
		Object.create(row),
		{ id: 1, parent: "p", title: "t" },
		{ id: "", parent: "p", title: "x" },
		{ id: "1", parent: "p", title: () => 0 },
		Object.defineProperty({ parent: "p", title: 0 }, "id", {
			get() {
				throw Error("reader ran");
			},
		}),
	])
		expect(() => project(invalid)).toThrow();
	expect(() => project({ id: "1", parent: "p" })).toThrow();
	expect(() => rowResource({ ...spec, id: "__proto__" })).toThrow();
	expect(() => rowResource({ ...spec, attributes: [] as never })).toThrow();
	const versions = Array.from({ length: 128 }, () => nextResourceVersion());
	expect(new Set(versions).size).toBe(128);
	expect(versions.every((v) => /^[\x21-\x7e]+$/.test(v))).toBe(true);
});

test("Drizzle metadata is data-only, unambiguous and captured before row loading", () => {
	const cols: Record<string, object> = {};
	const table = {
		[Symbol.for("drizzle:IsDrizzleTable")]: true,
		[Symbol.for("drizzle:PgInlineForeignKeys")]: [],
		[Symbol.for("drizzle:SQLiteInlineForeignKeys")]: [],
		[Symbol.for("drizzle:Name")]: "docs",
		[Symbol.for("drizzle:Schema")]: undefined,
		[Symbol.for("drizzle:Columns")]: cols,
	};
	for (const key of ["tenant", "id", "version", "folder", "title", "extra"])
		cols[key] = { name: key, table };
	const spec = {
		dialect: "postgres",
		resourceType: "doc",
		sharingTablePrefix: "doc",
		tenantColumn: "tenant",
		idColumn: "id",
		resourceVersionColumn: "version",
		ancestors: [{ type: "folder", id: "folder" }],
		attributes: { label: "title" },
		fields: [{ field: "label", column: "title", codec: "text" }],
	} as const;
	expect(() =>
		descriptorFromDrizzleTable({ ...table, [Symbol.for("drizzle:IsDrizzleTable")]: false }, spec),
	).toThrow();
	Object.assign(table, cols);
	const d = descriptorFromDrizzleTable(table, spec);
	expect(d.table).toBe("public.docs");
	expect(d.managed?.fields).toEqual([{ field: "label", column: "title", codec: "text" }]);
	expect(d.resourceFromRow({ id: "1", folder: "f", title: "t", extra: "x" }).attributes).toEqual({
		label: "t",
	});
	for (const override of [
		{ idColumn: "unknown" },
		{ ancestors: null },
		{ unlisted: "ignored" },
		{ resourceType: "5" },
		{ sharingTablePrefix: "Z" },
		{ dialect: "other" },
		{ tenantColumn: "id" },
		{ fields: [{ field: "x", column: "id", codec: "text" }] },
		{ fields: [...spec.fields, ...spec.fields] },
	])
		expect(() => descriptorFromDrizzleTable(table, { ...spec, ...override } as never)).toThrow();
	cols.alias = { name: "ID", table };
	Object.assign(table, { alias: cols.alias });
	expect(() => descriptorFromDrizzleTable(table, spec)).toThrow();
	delete cols.alias;
	cols.rev = { name: "Rolebook_sharing_revision", table };
	Object.assign(table, { rev: cols.rev });
	expect(() => descriptorFromDrizzleTable(table, spec)).toThrow();
	delete cols.rev;
	expect(
		descriptorFromDrizzleTable(table, {
			...spec,
			dialect: "sqlite",
			ancestors: [],
			fields: [],
			attributes: {},
		}).managed,
	).toBeUndefined();
	Object.defineProperty(cols, "title", {
		get() {
			throw new Error("getter ran");
		},
	});
	expect(() => descriptorFromDrizzleTable(table, spec)).toThrow("own data property");
});

test("schema rendering inventories qualified and unqualified trusted migration relations", () => {
	const d = {
		resourceType: "doc",
		table: "app.docs",
		tenantColumn: "tenant",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "rb",
	};
	const render = (format: "prisma" | "drizzle", overrides: object = {}) =>
		ormSchema(
			format,
			{
				resources: [d],
				journalPrefixes: ["guard"],
				policyStoreTablePrefix: "policy",
				...overrides,
			},
			"app",
			() => [{ name: "sharing", sql: 'CREATE TABLE "rb_owner" (id text)' }],
			() => [
				{ name: "policy", sql: 'CREATE TABLE IF NOT EXISTS "auth"."policy_active" (id text)' },
			],
			() => [{ name: "guard", sql: "CREATE TABLE guard_receipt (id text)" }],
		);
	expect(render("prisma")).toContain('"auth.policy_active"');
	expect(render("drizzle")).toContain('"!rb_owner"');
	for (const override of [
		{ resources: [] },
		{ resources: [d, d] },
		{ resources: [{ ...d, idColumn: "tenant" }] },
		{ journalPrefixes: "bad" },
		{ policyStoreTablePrefix: "bad!" },
	])
		expect(() => render("prisma", override)).toThrow();
});
