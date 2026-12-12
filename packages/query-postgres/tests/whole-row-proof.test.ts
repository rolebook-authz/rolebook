import { expect, test } from "bun:test";
import { admit } from "../src/admission.js";
import { fixedRowCertificate } from "../src/certificate.js";
import { col, simple } from "./fixtures.js";
import { inspect, postgres, registry } from "./postgres.js";

test("whole-row-proof: check the whole fixed chain and concrete action on every policy", () => {
	const source = { ...simple("app"), ancestors: [{ type: "folder", id: col("folder") }] };
	const doc = { actions: ["read"], parent: "folder" };
	const root = { actions: ["read"] };
	const policy = { resources: { document: doc, folder: root }, roles: {} };
	expect(fixedRowCertificate(source, policy, true)).toBe(true);
	expect(fixedRowCertificate(source, policy, false)).toBe(false);
	expect(fixedRowCertificate({ ...source, ancestors: { jsonb: "path" } }, policy, true)).toBe(
		false,
	);
	const repeated = { ...source, ancestors: [...source.ancestors, ...source.ancestors] };
	expect(
		fixedRowCertificate(
			repeated,
			{ ...policy, resources: { document: doc, folder: { ...root, recursive: true } } },
			true,
		),
	).toBe(false);
	expect(() => fixedRowCertificate(repeated, policy, true)).toThrow("AUTHORITY_INVALID");
	for (const document of [root, { ...doc, actions: ["other"] }, { ...doc, parent: "wrong" }]) {
		expect(() =>
			fixedRowCertificate(
				source,
				{ ...policy, resources: { ...policy.resources, document } },
				true,
			),
		).toThrow("AUTHORITY_INVALID");
	}
	expect(() => fixedRowCertificate({ ...source, ancestors: [] }, policy, true)).toThrow(
		"AUTHORITY_INVALID",
	);
});

postgres(
	"whole-row-proof: unread facts, masked values and exact CHECK grammar",
	async ({ schema, reader, admin, major }) => {
		await admin.query(`create table documents(tenant text not null,doc bigint primary key,unread text,marker boolean not null,
 path jsonb,extra text,short varchar(256),wide varchar(257),id varchar(64) not null check(octet_length(id)>=1),
 constraint unread_bound check(octet_length(unread)<=513),check(octet_length(extra)<=512));
 insert into documents values('a',1,repeat('x',513),false,'[]',null,null,null,'p');
 alter table documents add constraint untrusted check(octet_length(unread)<=512) not valid`);
		const source = {
			...simple(schema),
			key: col("doc", "int8"),
			observable: [{ name: "title", column: col("extra") }],
		};
		const fact = (name: string) => ({
			...source,
			facts: [{ fact: "ignored", value: col(name), present: "marker" }],
		});
		const unread = registry(fact("unread"));
		expect((await inspect(reader, unread)).admission.storageCertified).toBe(false);
		for (const name of ["short", "extra", "tenant"])
			expect((await inspect(reader, registry(fact(name)))).admission.storageCertified).toBe(true);
		for (const variant of [
			fact("wide"),
			{ ...source, ancestors: { jsonb: "path" } },
			{ ...source, facts: [{ fact: "ignored", value: col("path", "jsonb") }] },
		])
			expect((await inspect(reader, registry(variant))).admission.storageCertified).toBe(false);
		const parent = registry({ ...source, ancestors: [{ type: "parent", id: col("id") }] });
		expect((await inspect(reader, parent)).admission.storageCertified).toBe(true);
		await admin.query("alter table documents alter column id type varchar(65)");
		expect((await inspect(reader, parent)).admission.storageCertified).toBe(false);
		await admin.query("alter table documents alter column id drop not null");
		await expect(inspect(reader, parent)).rejects.toThrow("SOURCE_INVALID");
		if (major === 18) {
			await admin.query(
				"alter table documents add constraint unenforced check(octet_length(unread)<=512) not enforced",
			);
			expect((await inspect(reader, unread)).admission.storageCertified).toBe(false);
			await admin.query(
				"alter table documents add column computed text generated always as ('ok') virtual",
			);
			await expect(inspect(reader, registry(fact("computed")))).rejects.toThrow("SOURCE_INVALID");
		}
		await admin.query("delete from documents;alter table documents validate constraint untrusted");
		const proven = await inspect(reader, unread);
		expect(proven.admission.storageCertified).toBe(true);
		await admin.query("alter table documents drop constraint untrusted");
		await expect(inspect(reader, unread, proven.admission)).rejects.toThrow("SOURCE_CHANGED");
		await admin.query("alter table documents alter column marker drop not null");
		await expect(inspect(reader, unread)).rejects.toThrow("SOURCE_INVALID");
	},
);

postgres(
	"whole-row-proof: require exact CHECK evidence on each attached partition",
	async ({ schema, admin, reader }) => {
		await admin.query(`create table documents(tenant text not null,doc bigint not null,"Unread" text, primary key(tenant,doc),
 constraint bounded check(octet_length("Unread")<=512)) partition by list(tenant);
 create table leaf("Unread" text,doc bigint not null,tenant text not null,constraint bounded check(octet_length("Unread")<=512));
 alter table documents attach partition leaf default`);
		const r = registry({
			...simple(schema),
			key: col("doc", "int8"),
			facts: [{ fact: "ignored", value: col("Unread") }],
		});
		const a = await inspect(reader, r);
		expect(a.admission.storageCertified).toBe(true);
		const leaf = Number((await admin.query("select 'leaf'::regclass::oid as id")).rows[0].id);
		// Mutate only the leaf's evidence. A valid parent cannot stand in for it.
		for (const kind of ["constraint", "slot"]) {
			const rows = a.rows.map((row) => {
				if (row[5] !== kind) return row;
				const v = JSON.parse(String(row[6]));
				if (v[1] !== leaf || (kind === "constraint" && v[2] !== "c")) return row;
				v[5] = false;
				return [...row.slice(0, 6), JSON.stringify(v), ...row.slice(7)];
			});
			expect(() => admit(r, rows, a.admission)).toThrow("SOURCE_CHANGED");
			if (kind === "constraint") expect(admit(r, rows).admission.storageCertified).toBe(false);
			else expect(() => admit(r, rows)).toThrow("SOURCE_INVALID");
		}
	},
);

postgres(
	"whole-row-proof: revalidate the credited CHECK when an older equivalent becomes valid",
	async ({ schema, admin, reader }) => {
		await admin.query(`create table documents(tenant text not null,doc bigint primary key,unread text);
   alter table documents add constraint older check(octet_length(unread)<=512) not valid;
   alter table documents add constraint credited check(octet_length(unread)<=512)`);
		const r = registry({
			...simple(schema),
			key: col("doc", "int8"),
			facts: [{ fact: "ignored", value: col("unread") }],
		});
		const { admission } = await inspect(reader, r);
		expect(admission.storageCertified).toBe(true);
		await admin.query("alter table documents validate constraint older");
		expect((await inspect(reader, r, admission)).admission).toEqual(admission);
		const fresh = await inspect(reader, r);
		expect(fresh.admission.storageCertified).toBe(true);
		expect(fresh.admission.fingerprint).not.toBe(admission.fingerprint);
		await admin.query("alter table documents drop constraint credited");
		await expect(inspect(reader, r, admission)).rejects.toThrow("SOURCE_CHANGED");
		await inspect(reader, r, fresh.admission);
	},
);
