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
