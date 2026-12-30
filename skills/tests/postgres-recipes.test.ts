import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
} from "@rolebook/sharing-postgres";
import { REPO_ROOT, SKILLS_ROOT } from "../scripts/lib/manifest.js";

test("the setup and deploy runners use the complete PostgreSQL list before and after adding custom roles", async () => {
	const snippets = resolve(import.meta.dir, "../.snippets");
	const root = mkdtempSync(resolve(SKILLS_ROOT, ".postgres-recipes-"));
	const globals = globalThis as Record<string, unknown>;
	const previous = globals.executor;
	const queries: string[] = [];
	try {
		globals.executor = {
			async query(sql) {
				queries.push(sql);
				return { rows: [], rowCount: 0 };
			},
			async transaction() {
				throw new Error("Unexpected application transaction");
			},
		} satisfies ParameterizedSqlExecutor;
		// Each app uses the real storage module in place of the declarations in the deploy recipe.
		for (const skill of ["rolebook-add-sharing", "rolebook-custom-roles"]) {
			const dir = resolve(root, skill);
			mkdirSync(dir);
			for (const [source, file] of [
				[skill, "storage-postgres.ts"],
				["rolebook-add-sharing", "migrate.ts"],
				["rolebook-operate-sharing", "deploy-migrate-postgres.ts"],
				["rolebook-operate-sharing", "rollback-plan-postgres.ts"],
			] as const) {
				copyFileSync(resolve(snippets, source, "authz", file), resolve(dir, file));
			}
			const { projectResource } = await import(`${dir}/storage-postgres.ts`);
			const expected = [
				...(skill === "rolebook-custom-roles"
					? createPolicyStoreMigrations({ schema: "public" })
					: []),
				...createResourceSharingMigrations(projectResource),
			];
			const { migrateSharing } = await import(`${dir}/migrate.ts`);
			const { migrateOnDeploy } = await import(`${dir}/deploy-migrate-postgres.ts`);
			for (const run of [migrateSharing, migrateOnDeploy]) {
				queries.length = 0;
				await run();
				expect(queries).toHaveLength(expected.length);
				for (const [i, step] of expected.entries()) expect(queries[i]).toEndWith(step.sql);
			}
		}
		const config = resolve(root, "tsconfig.json");
		writeFileSync(
			config,
			JSON.stringify({
				extends: "../tsconfig.snippets.json",
				include: ["**/*.ts", "../tests/snippet-globals.d.ts"],
			}),
		);
		execFileSync(resolve(REPO_ROOT, "node_modules/.bin/tsc"), ["-p", config], { stdio: "inherit" });
	} finally {
		if (previous === undefined) delete globals.executor;
		else globals.executor = previous;
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
