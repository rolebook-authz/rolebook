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
