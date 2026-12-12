/**
 * `migrate plan` on a `@rolebook/sharing-postgres` whose policy-store migrations ignore `schema`, as
 * the released 1.0.0 and 1.1.0 do: simulated by replacing the module with a copy whose builder drops
 * the option. The plan is refused and nothing is printed. The real module is restored after the file.
 */
import { afterAll, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as real from "@rolebook/sharing-postgres";
import { run } from "./harness.js";

const ENTRY = "@rolebook/sharing-postgres";
const original = { ...real };
afterAll(() => {
	mock.module(ENTRY, () => original);
});

const resource = {
	resourceType: "project",
	table: ["rb_app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
};

function project(config: object): string {
	const cwd = mkdtempSync(join(tmpdir(), "rb-migrate-"));
	writeFileSync(join(cwd, "rolebook.storage.json"), JSON.stringify(config));
	return cwd;
}

test("a policy-store builder that ignores schema is refused before anything is printed", async () => {
	const withPolicy = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const withoutPolicy = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
	});
	mock.module(ENTRY, () => ({
		...original,
		createPolicyStoreMigrations: (options: { tablePrefix: string }) =>
			original.createPolicyStoreMigrations({ tablePrefix: options.tablePrefix }),
	}));
	try {
		const refused = await run(["migrate", "plan"], { cwd: withPolicy, env: {} });
		expect(refused.code).toBe(2);
		expect(refused.stdout).toBe("");
		expect(refused.stderr).toContain("does not qualify the policy store by expectedSchema");
		expect(refused.stderr).toContain("@rolebook/sharing-postgres 1.2.0 or later");
		// Without a policy store there is no schema-qualified step to refuse.
		const resources = await run(["migrate", "plan"], { cwd: withoutPolicy, env: {} });
		expect(resources.code).toBe(0);
		expect(resources.stdout).toContain("CREATE TABLE");
	} finally {
		mock.module(ENTRY, () => original);
	}
	const plan = await run(["migrate", "plan"], { cwd: withPolicy, env: {} });
	expect(plan.code).toBe(0);
	expect(plan.stdout).toContain('"rb_app"."policy_policy_version"');
	rmSync(withPolicy, { recursive: true });
	rmSync(withoutPolicy, { recursive: true });
});

/** A `migrate plan` run against a substituted policy-store builder; the real module is restored. */
async function planWith(
	cwd: string,
	builder: (options: { tablePrefix: string; schema?: string }) => readonly {
		name: string;
		sql: string;
	}[],
) {
	mock.module(ENTRY, () => ({ ...original, createPolicyStoreMigrations: builder }));
	try {
		return await run(["migrate", "plan"], { cwd, env: {} });
	} finally {
		mock.module(ENTRY, () => original);
	}
}

const unqualified = (options: { tablePrefix: string }) =>
	original.createPolicyStoreMigrations({ tablePrefix: options.tablePrefix });

test("the policy-store steps are built once: a builder that changes its answer cannot print unchecked SQL", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	let calls = 0;
	const changing = await planWith(cwd, (options) => {
		calls += 1;
		// Qualified the first time, unqualified on any later call.
		return calls === 1 ? original.createPolicyStoreMigrations(options) : unqualified(options);
	});
	expect(calls).toBe(1);
	expect(changing.code).toBe(0);
	// What is printed is what was checked: every policy-store table in the expected schema.
	for (const table of ["policy_policy_version", "policy_policy_header", "policy_policy_catalog"])
		expect(changing.stdout).toContain(`CREATE TABLE IF NOT EXISTS "rb_app"."${table}"`);
	expect(changing.stdout).not.toContain('CREATE TABLE IF NOT EXISTS "policy_policy_version"');
	rmSync(cwd, { recursive: true });
});

test("a qualifier that appears only in a comment, or on only some tables, is refused", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const commented = await planWith(cwd, (options) =>
		unqualified(options).map((step) => ({
			name: step.name,
			sql: `-- "rb_app".\n/* "rb_app"."${options.tablePrefix}_policy_version" */\n${step.sql}`,
		})),
	);
	expect(commented.code).toBe(2);
	expect(commented.stdout).toBe("");
	expect(commented.stderr).toContain("does not qualify the policy store by expectedSchema");
	// One table left unqualified among qualified ones (here the policy header).
	const partial = await planWith(cwd, (options) =>
		original.createPolicyStoreMigrations(options).map((step) => ({
			name: step.name,
			sql: step.sql.replaceAll(
				`"rb_app"."${options.tablePrefix}_policy_header"`,
				`"${options.tablePrefix}_policy_header"`,
			),
		})),
	);
	expect(partial.code).toBe(2);
	expect(partial.stdout).toBe("");
	// A table created in another schema.
	const elsewhere = await planWith(cwd, (options) =>
		original.createPolicyStoreMigrations({ ...options, schema: "public" }),
	);
	expect(elsewhere.code).toBe(2);
	rmSync(cwd, { recursive: true });
});

test("the real adapter's plan passes for schemas and prefixes that share names or case", async () => {
	for (const [expectedSchema, policyStoreTablePrefix] of [
		// The schema is named like one of the family's tables: a qualifier, never a mention.
		["Policy_policy_version", "Policy"],
		["policy_policy_audit", "policy"],
		["public", "policy"],
		["Mixed_Case", "Rb"],
	] as const) {
		const cwd = project({
			dialect: "postgres",
			expectedSchema,
			resources: [resource],
			policyStoreTablePrefix,
		});
		const plan = await run(["migrate", "plan"], { cwd, env: {} });
		expect({ expectedSchema, code: plan.code, stderr: plan.stderr }).toEqual({
			expectedSchema,
			code: 0,
			stderr: "",
		});
		expect(plan.stdout).toContain(
			`CREATE TABLE IF NOT EXISTS "${expectedSchema}"."${policyStoreTablePrefix}_policy_version"`,
		);
		rmSync(cwd, { recursive: true });
	}
});

test("a CREATE TABLE inside a string literal or a dollar-quoted body does not count", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const create = 'CREATE TABLE IF NOT EXISTS "rb_app"."policy_policy_header"';
	const replacing = (replacement: string) =>
		planWith(cwd, (options) =>
			original.createPolicyStoreMigrations(options).map((step) => ({
				name: step.name,
				sql: step.sql.replace(create, replacement),
			})),
		);
	// The header table is no longer created at the top level; every mention is still qualified.
	const literal = await replacing(`SELECT '${create}';\nCREATE TEMP TABLE scratch`);
	expect(literal.code).toBe(2);
	expect(literal.stdout).toBe("");
	expect(literal.stderr).toContain("does not qualify the policy store by expectedSchema");
	const body = await replacing(
		`DO $body$ BEGIN ${create} (x int); END $body$;\nCREATE TEMP TABLE scratch`,
	);
	expect(body.code).toBe(2);
	expect(body.stdout).toBe("");
	// An unqualified mention inside a body is a mention all the same.
	const inBody = await planWith(cwd, (options) =>
		original.createPolicyStoreMigrations(options).map((step, index) => ({
			name: step.name,
			sql:
				index === 0
					? `${step.sql}\nDO $$ BEGIN PERFORM 1 FROM "${options.tablePrefix}_policy_version"; END $$;`
					: step.sql,
		})),
	);
	expect(inBody.code).toBe(2);
	expect(inBody.stdout).toBe("");
	rmSync(cwd, { recursive: true });
});

test("an unquoted mention is case-folded as PostgreSQL does: a mixed-case bare name is refused", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const mixed = await planWith(cwd, (options) =>
		original.createPolicyStoreMigrations(options).map((step, index) => ({
			name: step.name,
			sql: index === 0 ? `${step.sql}\nGRANT SELECT ON Policy_Policy_Header TO PUBLIC;` : step.sql,
		})),
	);
	expect(mixed.code).toBe(2);
	expect(mixed.stdout).toBe("");
	expect(mixed.stderr).toContain("does not qualify the policy store by expectedSchema");
	// Qualified by an unquoted schema that folds to the expected one, it is accepted.
	const folded = await planWith(cwd, (options) =>
		original.createPolicyStoreMigrations(options).map((step, index) => ({
			name: step.name,
			sql:
				index === 0
					? `${step.sql}\nGRANT SELECT ON RB_APP.Policy_Policy_Header TO PUBLIC;`
					: step.sql,
		})),
	);
	expect(folded.code).toBe(0);
	expect(folded.stdout).toContain("GRANT SELECT ON RB_APP.Policy_Policy_Header TO PUBLIC;");
	rmSync(cwd, { recursive: true });
});

test("SQL the check cannot read is refused with a clear message", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	for (const tail of [
		`SELECT 'unterminated`,
		`SELECT $tag$ unterminated`,
		`/* unterminated`,
		`SELECT U&"d\\0061ta"`,
		"SELECT `x`",
	]) {
		const refused = await planWith(cwd, (options) =>
			original.createPolicyStoreMigrations(options).map((step, index) => ({
				name: step.name,
				sql: index === 0 ? `${step.sql}\n${tail}` : step.sql,
			})),
		);
		expect({ tail, code: refused.code, stdout: refused.stdout }).toEqual({
			tail,
			code: 2,
			stdout: "",
		});
		expect(refused.stderr).toContain(
			"emitted policy-store SQL that rolebook migrate plan cannot check",
		);
	}
	rmSync(cwd, { recursive: true });
});

test("only a CREATE TABLE at the head of a top-level statement counts: EXPLAIN CREATE TABLE ... AS creates nothing", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const create = 'CREATE TABLE IF NOT EXISTS "rb_app"."policy_policy_header"';
	const explained = await planWith(cwd, (options) =>
		original.createPolicyStoreMigrations(options).map((step) => ({
			name: step.name,
			sql: step.sql.replace(
				create,
				'EXPLAIN CREATE TABLE "rb_app"."policy_policy_header" AS SELECT 1;\nCREATE TEMP TABLE scratch',
			),
		})),
	);
	expect(explained.code).toBe(2);
	expect(explained.stdout).toBe("");
	expect(explained.stderr).toContain("does not qualify the policy store by expectedSchema");
	rmSync(cwd, { recursive: true });
});

test("a policy-store table qualifying a column must itself be qualified: COMMENT ON COLUMN table.column is refused, schema.table.column accepted", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const appending = (tail: string) =>
		planWith(cwd, (options) =>
			original.createPolicyStoreMigrations(options).map((step, index) => ({
				name: step.name,
				sql: index === 0 ? `${step.sql}\n${tail}` : step.sql,
			})),
		);
	for (const tail of [
		"COMMENT ON COLUMN policy_policy_header.id IS 'x';",
		'COMMENT ON COLUMN "policy_policy_header"."id" IS \'x\';',
		// Qualified by another schema, or with something before the schema.
		"COMMENT ON COLUMN public.policy_policy_header.id IS 'x';",
		"COMMENT ON COLUMN db.rb_app.policy_policy_header.id IS 'x';",
	]) {
		const refused = await appending(tail);
		expect({ tail, code: refused.code, stdout: refused.stdout }).toEqual({
			tail,
			code: 2,
			stdout: "",
		});
	}
	const qualified = await appending(
		'COMMENT ON COLUMN "rb_app"."policy_policy_header".id IS \'x\';',
	);
	expect(qualified.code).toBe(0);
	expect(qualified.stdout).toContain('COMMENT ON COLUMN "rb_app"."policy_policy_header".id');
	rmSync(cwd, { recursive: true });
});

test("a column name is table.column or schema.table.column: a two-part name is an unqualified table, even spelt like the schema", async () => {
	// The schema is named like one of the family's tables, so `policy_policy_audit.id` could be
	// misread as that schema qualifying `id`: in a column name it is the unqualified table.
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "policy_policy_audit",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const appending = (tail: string) =>
		planWith(cwd, (options) =>
			original.createPolicyStoreMigrations(options).map((step, index) => ({
				name: step.name,
				sql: index === 0 ? `${step.sql}\n${tail}` : step.sql,
			})),
		);
	for (const tail of [
		"COMMENT ON COLUMN policy_policy_audit.id IS 'x';",
		// The schema and a table as table.column: no schema at all.
		"COMMENT ON COLUMN policy_policy_audit.policy_policy_header IS 'x';",
		"SECURITY LABEL FOR selinux ON COLUMN policy_policy_audit.id IS 'x';",
		"COMMENT ON COLUMN db.policy_policy_audit.policy_policy_header.id IS 'x';",
		"DO $$ DECLARE v policy_policy_audit.id%TYPE; BEGIN NULL; END $$;",
		"DO $$ DECLARE v public.policy_policy_header.id%TYPE; BEGIN NULL; END $$;",
	]) {
		const refused = await appending(tail);
		expect({ tail, code: refused.code, stdout: refused.stdout }).toEqual({
			tail,
			code: 2,
			stdout: "",
		});
		expect(refused.stderr).toContain("does not qualify the policy store by expectedSchema");
	}
	for (const tail of [
		"COMMENT ON COLUMN policy_policy_audit.policy_policy_audit.id IS 'x';",
		"COMMENT ON COLUMN policy_policy_audit.policy_policy_header.policy_policy_audit IS 'x';",
		"DO $$ DECLARE v policy_policy_audit.policy_policy_header.id%TYPE; w integer; BEGIN NULL; END $$;",
		// Names that touch neither the schema nor the family.
		"COMMENT ON COLUMN app.notes.id IS 'x';",
		// A nested block comment, a positional parameter and an E'' literal with a backslash-escaped
		// quote are not names: a family table inside the comment or the literal is not a mention.
		"/* outer /* policy_policy_header */ still a comment */ SELECT 1;",
		"PREPARE q AS SELECT $1::text, 1.5e3, .5;",
		"SELECT E'it\\'s policy_policy_header';",
		"DO $$ DECLARE v notes.id%TYPE; BEGIN NULL; END $$;",
	]) {
		const accepted = await appending(tail);
		expect({ tail, code: accepted.code, stderr: accepted.stderr }).toEqual({
			tail,
			code: 0,
			stderr: "",
		});
	}
	rmSync(cwd, { recursive: true });
});

test("a carriage return ends a line comment, as a line feed does", async () => {
	const cwd = project({
		dialect: "postgres",
		expectedSchema: "rb_app",
		resources: [resource],
		policyStoreTablePrefix: "policy",
	});
	const hidden = await planWith(cwd, (options) =>
		original.createPolicyStoreMigrations(options).map((step, index) => ({
			name: step.name,
			sql:
				index === 0
					? `${step.sql}\n-- a note\rGRANT SELECT ON policy_policy_header TO PUBLIC;`
					: step.sql,
		})),
	);
	expect(hidden.code).toBe(2);
	expect(hidden.stdout).toBe("");
	expect(hidden.stderr).toContain("does not qualify the policy store by expectedSchema");
	rmSync(cwd, { recursive: true });
});
