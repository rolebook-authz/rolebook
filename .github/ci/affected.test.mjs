/* global process */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { changedPaths, select, workspaceDependencies } from "./affected.mjs";
import { groupEvent, queueRepository } from "./queue-fixture.mjs";

const p = {
	components: {
		"apps/web": {},
		"apps/api": {},
		"packages/shared": {},
		"apps/native": { native: true },
	},
	groups: {
		web: { components: ["apps/web"] },
		api: { components: ["apps/api"] },
		native: { components: ["apps/native"] },
	},
};
const m = {
	"apps/web": { name: "web", dependencies: { shared: "workspace:*" } },
	"apps/api": { name: "api" },
	"packages/shared": { name: "shared" },
};
test("isolated clients do not test unrelated clients", () => {
	const s = select(["apps/web/a.ts"], p, m);
	assert.equal(s.web, true);
	assert.equal(s.api, false);
	assert.equal(s.native, false);
});
test("shared code selects its declared consumer", () => {
	const s = select(["packages/shared/a.ts"], p, m);
	assert.equal(s.web, true);
	assert.equal(s.api, false);
});
test("independent sites never become invalid root workspace filters", () => {
	const policy = {
		components: { site: {}, shared: {} },
		workspaces: ["shared"],
		groups: { root: { components: ["shared"] }, site: { components: ["site"] } },
	};
	const manifests = {
		site: { name: "site", dependencies: { shared: "workspace:*" } },
		shared: { name: "shared" },
	};
	const site = select(["site/page.ts"], policy, manifests);
	assert.deepEqual(site.selected, ["site"]);
	assert.equal(site.root, false);
	assert.equal(site.site, true);
	const shared = select(["shared/index.ts"], policy, manifests);
	assert.deepEqual(shared.selected, ["shared", "site"]);
	assert.equal(shared.site, true);
});
test("docs need no application checks", () => {
	for (const path of ["docs/guide.md", "README.md"]) {
		const s = select([path], p, m);
		assert.equal(s.code, false, path);
		assert.equal(s.api, false, path);
	}
});
test("CI configuration changes run every check", () => {
	for (const paths of [
		[".github/workflows/ci.yml"],
		[".github/ci/affected.json"],
		["docs/guide.md", ".github/scripts/check.ts"],
	]) {
		const s = select(paths, p, m);
		assert.equal(s.full, true, paths.join(" "));
		assert.equal(s.web, true, paths.join(" "));
		assert.equal(s.api, true, paths.join(" "));
		assert.equal(s.native, true, paths.join(" "));
	}
});
test("empty diff is lightweight and manual full is explicit", () => {
	assert.equal(select([], p, m).code, false);
	const s = select(null, p, m);
	assert.equal(s.web, true);
	assert.equal(s.api, true);
	assert.equal(s.native, true);
});
test("unknown root tooling selects JS but not unrelated native builds", () => {
	const s = select(["tsconfig.json"], p, m);
	assert.equal(s.web, true);
	assert.equal(s.api, true);
	assert.equal(s.native, false);
});
test("an unavailable diff fails rather than triggering full CI", () => {
	assert.throws(() => changedPaths("pull_request", {}));
	assert.deepEqual(changedPaths("workflow_dispatch", {}), { paths: null, base: "" });
});
test("the full PR includes earlier commits and both sides of a rename", () => {
	const cwd = mkdtempSync(join(tmpdir(), "affected-ci-"));
	const git = (...args) => execFileSync("git", args, { cwd }).toString().trim();
	try {
		git("init", "-q");
		git("config", "user.name", "CI test");
		git("config", "user.email", "ci@example.invalid");
		mkdirSync(join(cwd, "apps/web"), { recursive: true });
		writeFileSync(join(cwd, "apps/web/a.ts"), "a");
		git("add", ".");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		writeFileSync(join(cwd, "apps/web/b.ts"), "b");
		git("add", ".");
		git("commit", "-qm", "earlier");
		mkdirSync(join(cwd, "apps/api"), { recursive: true });
		renameSync(join(cwd, "apps/web/a.ts"), join(cwd, "apps/api/a.ts"));
		git("add", "-A");
		git("commit", "-qm", "rename");
		for (const full of [false, true]) {
			const event = { pull_request: { base: { sha: base } } };
			const changed = changedPaths("pull_request", event, cwd, full);
			assert.equal(changed.base, base);
			assert.deepEqual(changed.paths.sort(), ["apps/api/a.ts", "apps/web/a.ts", "apps/web/b.ts"]);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("a merge group is refused unless the checkout is the two-parent merge in the event", (t) => {
	const { cwd, git, main, branch, merge } = queueRepository(t, { "a.ts": "a", "b.ts": "b" });
	const a = branch(main, { "a.ts": "changed" });
	const b = branch(main, { "b.ts": "changed" });
	const first = merge(main, a);
	const second = merge(first, b);
	const tree = `${second}^{tree}`;
	const octopus = git("commit-tree", tree, "-p", first, "-p", b, "-p", a, "-m", "three parents");
	const single = git("commit-tree", tree, "-p", first, "-m", "one parent");

	const run = (checkout, event, full) => {
		git("checkout", "-q", "--detach", checkout);
		return changedPaths("merge_group", event, cwd, full);
	};
	assert.deepEqual(run(second, groupEvent(second, first), false), {
		paths: ["b.ts"],
		base: first,
	});
	assert.deepEqual(run(second, groupEvent(second, first), true), { paths: null, base: first });

	const refused = {
		"HEAD is not the group's head": [first, groupEvent(second, first)],
		"HEAD is the pull request": [b, groupEvent(second, first)],
		"one parent": [single, groupEvent(single, first)],
		"three parents": [octopus, groupEvent(octopus, first)],
		"no parent": [main, groupEvent(main, undefined)],
		"main as the base behind another entry": [second, groupEvent(second, main)],
		"the second parent as the base": [second, groupEvent(second, b)],
		"no base": [second, groupEvent(second, undefined)],
		"a short base": [second, groupEvent(second, first.slice(0, 12))],
		"no head": [second, groupEvent(undefined, first)],
		"another target branch": [second, groupEvent(second, first, "refs/heads/release")],
		"a short target name": [second, groupEvent(second, first, "main")],
		"no target branch": [second, groupEvent(second, first, null)],
		"no merge group": [second, {}],
	};
	for (const [name, [checkout, event]] of Object.entries(refused))
		for (const full of [false, true])
			assert.throws(
				() => run(checkout, event, full),
				/^Error: The checkout is not the merge group in the event/,
				`${name}, full: ${full}`,
			);
	assert.throws(
		() => run(second, groupEvent(a, main, "refs/heads/release")),
		(error) =>
			[
				`"HEAD":"${second}"`,
				`"parents":["${first}","${b}"]`,
				`"head_sha":"${a}"`,
				`"base_sha":"${main}"`,
				'"base_ref":"refs/heads/release"',
			].every((part) => error.message.includes(part)),
	);
});

test("a merge group selects only what its own entry changes, with both sides of a rename", (t) => {
	const { cwd, main, branch, merge } = queueRepository(t, {
		"apps/web/a.ts": "a long enough file to be detected as a rename",
		"packages/shared/a.ts": "a",
	});
	const a = branch(main, { "packages/shared/a.ts": "changed" });
	const b = branch(main, {
		"apps/web/a.ts": null,
		"apps/api/a.ts": "a long enough file to be detected as a rename",
	});
	const first = merge(main, a);
	assert.deepEqual(changedPaths("merge_group", groupEvent(first, main), cwd).paths, [
		"packages/shared/a.ts",
	]);
	const second = merge(first, b);
	assert.deepEqual(changedPaths("merge_group", groupEvent(second, first), cwd).paths, [
		"apps/api/a.ts",
		"apps/web/a.ts",
	]);
});

test("a merge group selects a file that its entry changes back to what main has", (t) => {
	const { cwd, git, main, branch, merge } = queueRepository(t, { "a.ts": "main", "b.ts": "main" });
	const a = branch(main, { "a.ts": "changed", "b.ts": "changed" });
	const b = branch(a, { "a.ts": "main" });
	const first = merge(main, a);
	const second = merge(first, b);
	assert.equal(git("diff", "--name-only", main, second), "b.ts");
	assert.deepEqual(changedPaths("merge_group", groupEvent(second, first), cwd).paths, ["a.ts"]);
});
test("project policy references real declared components", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	for (const group of Object.values(policy.groups))
		for (const folder of group.components) assert.ok(folder in policy.components, folder);
});
test("secret scanning includes docs changes without application builds", () => {
	const policy = { ...p, groups: { ...p.groups, secrets: { components: [], changes: true } } };
	const s = select(["README.md"], policy, m);
	assert.equal(s.secrets, true);
	assert.equal(s.code, false);
	assert.equal(select([".github/workflows/ci.yml"], policy, m).secrets, true);
	assert.equal(select([], policy, m).secrets, false);
});
test("build prerequisites include optional and peer workspace dependencies", () => {
	const policy = {
		components: { web: {}, core: {}, plugin: {} },
		groups: {
			buildCore: { components: ["core"], build: true },
			buildPlugin: { components: ["plugin"], build: true },
			testCore: { components: ["core"] },
		},
	};
	const manifests = {
		web: {
			name: "web",
			peerDependencies: { core: "workspace:*" },
			optionalDependencies: { plugin: "workspace:*" },
		},
		core: { name: "core" },
		plugin: { name: "plugin" },
	};
	const s = select(["web/page.ts"], policy, manifests);
	assert.equal(s.buildCore, true);
	assert.equal(s.buildPlugin, true);
	assert.equal(s.testCore, false);
});
test("root component lint paths cannot silently expand to the entire monorepo", () => {
	const policy = {
		components: { ".": {}, website: {} },
		rootPaths: ["src", "tests"],
		groups: { core: { components: ["."] } },
	};
	const s = select(["src/main.ts"], policy, {
		".": { name: "core" },
		website: { name: "website" },
	});
	assert.equal(s.paths, "src tests website");
	assert.ok(!s.paths.split(" ").includes("."));
});
test("native-only changes cannot run unfiltered JavaScript workspace commands", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const [folder, config] of Object.entries(policy.components))
		if (config.native) {
			const s = select([`${folder}/__scope_probe__.swift`], policy, manifests);
			assert.equal(s.g0, false, `${folder} must not select JavaScript checks`);
		}
});
test("the committed docs component stays independent of API and native tests", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const docsComponent of policy.groups.docs?.components ?? []) {
		const s = select([`${docsComponent}/check-snippets.ts`], policy, manifests);
		assert.ok(s.selected.includes(docsComponent));
		for (const api of policy.groups.api?.components ?? [])
			assert.ok(!s.selected.includes(api), `${docsComponent} must not test ${api}`);
		for (const [folder, c] of Object.entries(policy.components))
			if (c.native) assert.ok(!s.selected.includes(folder));
	}
	for (const excluded of policy.excluded ?? [])
		assert.equal(select([`${excluded}/src/__scope_probe__.ts`], policy, manifests).code, false);
});
test("affected coverage preserves thresholds and does not require unrelated reports", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	if (!policy.coverageChecker) return;
	const checker = fileURLToPath(new URL("../../scripts/check-bun-coverage.mjs", import.meta.url));
	const cwd = mkdtempSync(join(tmpdir(), "affected-coverage-"));
	try {
		mkdirSync(join(cwd, "apps/api/src"), { recursive: true });
		mkdirSync(join(cwd, "apps/api/coverage"), { recursive: true });
		writeFileSync(join(cwd, "apps/api/src/main.ts"), "export const main = 1;");
		const run = (selected, args = ["--affected"]) =>
			spawnSync(process.execPath, [checker, ...args], {
				cwd,
				encoding: "utf8",
				env: {
					...process.env,
					CI_SELECTED: JSON.stringify(selected),
					SKILLFULLY_BUN_COVERAGE_PROOF: "0",
				},
			});
		assert.equal(run(["apps/website"]).status, 0);
		assert.notEqual(run(["apps/api"]).status, 0, "missing selected coverage fails");
		writeFileSync(
			join(cwd, "apps/api/coverage/lcov.info"),
			"SF:src/main.ts\nFNF:10\nFNH:10\nLF:10\nLH:10\nend_of_record\n",
		);
		assert.equal(run(["apps/api"]).status, 0, "unselected reports are unnecessary");
		writeFileSync(
			join(cwd, "apps/api/coverage/lcov.info"),
			"SF:src/main.ts\nFNF:10\nFNH:1\nLF:10\nLH:1\nend_of_record\n",
		);
		assert.notEqual(run(["apps/api"]).status, 0, "thresholds still apply");
		assert.notEqual(run([], []).status, 0, "manual full still requires every original report");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
test("unselected build dependencies are listed as prerequisites, dependencies first", () => {
	const policy = {
		components: { ".": {}, core: {}, kit: {}, plugin: {} },
		workspaces: [".", "core", "kit", "plugin"],
		groups: { plugin: { components: ["plugin"] } },
	};
	const manifests = {
		".": { name: "root" },
		core: { name: "core", peerDependencies: { root: "^1" } },
		kit: { name: "kit", devDependencies: { core: "workspace:*" } },
		plugin: { name: "plugin", devDependencies: { kit: "workspace:*", core: "workspace:*" } },
	};
	const s = select(["plugin/index.ts"], policy, manifests);
	assert.deepEqual(s.selected, ["plugin"]);
	assert.equal(s.prerequisites, ". core kit");
	assert.equal(select(["core/index.ts"], policy, manifests).prerequisites, ".");
	assert.equal(select(null, policy, manifests).prerequisites, "");
});
test("every project package check builds its prerequisites and gets PostgreSQL when it needs it", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const postgres = new Set(policy.groups.postgres.components);
	for (const folder of policy.workspaces ?? []) {
		if (folder === ".") continue;
		const s = select([`${folder}/src/__scope_probe__.ts`], policy, manifests);
		const built = new Set([...s.selected, ...s.prerequisites.split(" ").filter(Boolean)]);
		for (const dependency of s.selected) {
			// Native SDK consumers have no JavaScript manifest or workspace prerequisites.
			const pkg = manifests[dependency] ?? {};
			const deps = workspaceDependencies(pkg);
			for (const name of Object.keys(deps)) {
				const target = Object.keys(manifests).find((key) => manifests[key].name === name);
				if (target) assert.ok(built.has(target), `${folder}: ${dependency} needs ${target} built`);
			}
		}
		const tests = new URL(`../../${folder}/tests/`, import.meta.url);
		const needsPostgres = readdirSync(tests, { recursive: true }).some(
			(file) =>
				file.endsWith(".ts") &&
				readFileSync(new URL(file, tests), "utf8").includes("ROLEBOOK_POSTGRES_TEST_URL"),
		);
		if (needsPostgres) {
			assert.ok(postgres.has(folder), `${folder} reads ROLEBOOK_POSTGRES_TEST_URL`);
			assert.equal(s.postgres, true, `${folder} runs PostgreSQL suites`);
		}
	}
});
test("skills changes run g20 and build skills dependencies first", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const skills = select(["skills/src/rolebook-setup/SKILL.md"], policy, manifests);
	assert.equal(skills.g20, true);
	for (const group of ["g7", "g8", "g9", "g10", "g11", "g12", "g13", "g14"]) {
		assert.equal(skills[group], false, group);
	}
	const prerequisites = skills.prerequisites.split(" ").filter(Boolean);
	assert.equal(prerequisites.includes("skills"), false);
	const byName = new Map(Object.entries(manifests).map(([folder, pkg]) => [pkg.name, folder]));
	const direct = Object.keys(workspaceDependencies(manifests.skills))
		.map((name) => byName.get(name))
		.filter((folder) => folder !== undefined);
	for (const folder of direct) assert.ok(prerequisites.includes(folder), folder);
	for (let index = 0; index < prerequisites.length; index++) {
		const folder = prerequisites[index];
		const earlier = new Set(prerequisites.slice(0, index));
		for (const name of Object.keys(workspaceDependencies(manifests[folder] ?? {}))) {
			const target = byName.get(name);
			if (target && prerequisites.includes(target))
				assert.ok(earlier.has(target), `${target} before ${folder}`);
		}
	}
	assert.equal(select(["packages/sharing/src/index.ts"], policy, manifests).g20, true);
	assert.equal(select(["src/index.ts"], policy, manifests).g20, true);
	assert.equal(select(["scripts/docs/check-snippets.ts"], policy, manifests).g20, false);
	assert.equal(select(["docs/site/getting-started.mdx"], policy, manifests).g20, false);
	assert.equal(select(["docs/specs/agent-skills.md"], policy, manifests).g20, false);
	// A skill edit must also trigger docs verification so generated skill pages stay valid.
	assert.equal(skills.docs, true);
});

test("docs-only changes select scripts/docs lint paths without the library lint group", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const path of [
		"README.md",
		"docs/site/getting-started.mdx",
		"scripts/docs/check-snippets.ts",
		"docs/MAINTAINING.md",
	]) {
		const scope = select([path], policy, manifests);
		// ci.yml lints scripts/docs in the docs job because g15 gates the verify job's lint.
		assert.equal(scope.docs, true, path);
		assert.equal(scope.g15, false, path);
		assert.equal(scope.full, false, path);
		assert.equal(scope.paths, "scripts/docs", path);
	}
	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	const docsJob = workflow.slice(workflow.indexOf("\n  docs:\n"));
	assert.match(
		docsJob,
		/oxlint --deny-warnings --report-unused-disable-directives[^\n]* scripts\/docs\n/,
	);
	assert.match(docsJob, /oxfmt --check[^\n]* scripts\/docs\n/);
});

test("a docs page selects the tests that read it", () => {
	const root = new URL("../../", import.meta.url);
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest)
			manifests[folder] = JSON.parse(readFileSync(new URL(config.manifest, root), "utf8"));
	// The docs job also runs the tests in tests/ that read pages, each a whole file or by name.
	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	const docsJob = workflow.slice(
		workflow.indexOf("\n  docs:\n"),
		workflow.indexOf("\n  runtimes:\n"),
	);
	const docsTests = new Map(
		[...docsJob.matchAll(/^ *bun test (.+?)(?: -t "(.+)")?$/gm)].flatMap(([, files, name]) =>
			files.split(" ").map((file) => [file, name]),
		),
	);
	const covers = (page, reader, name) => {
		const scope = select([page], policy, manifests);
		// The root core job runs every file in tests/.
		if (reader.startsWith("tests/"))
			return (
				scope.core ||
				(scope.docs && docsTests.has(reader) && [undefined, name].includes(docsTests.get(reader)))
			);
		return scope.selected.some((folder) => reader.startsWith(`${folder}/`));
	};
	const tests = execFileSync(
		"git",
		["ls-files", "tests", "packages", "scripts", "skills", "examples", "experiments"],
		{ cwd: fileURLToPath(root), encoding: "utf8" },
	)
		.split("\n")
		.filter((path) => /\.test\.tsx?$/.test(path) && existsSync(new URL(path, root)));
	const reads = tests.flatMap((reader) =>
		[
			...readFileSync(new URL(reader, root), "utf8")
				.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")
				.matchAll(/["'`](?:\.\.\/)*(docs\/[\w./-]+\.mdx?)["'`]/g),
		]
			.map((match) => match[1])
			.filter((page) => existsSync(new URL(page, root)))
			// This test only classifies the path. It does not read the page.
			.filter(
				(page) => page !== "docs/RELEASING.md" || reader !== "tests/v4-changeset-check.test.ts",
			)
			.map((page) => ({ page, reader })),
	);
	for (const expected of [
		["docs/site/recipes/independent-groups.mdx", "packages/sharing-postgres/"],
		["docs/site/cli.mdx", "packages/cli/"],
		["docs/site/recipes/http-authorization.mdx", "tests/"],
	])
		assert.ok(
			reads.some(({ page, reader }) => page === expected[0] && reader.startsWith(expected[1])),
			`expected a test under ${expected[1]} to read ${expected[0]}`,
		);
	assert.deepEqual(
		reads.filter(({ page, reader }) => !covers(page, reader)),
		[],
		"add the page to inputs in affected.json",
	);
	// The README tests: the examples it names, and the package versions it pins.
	assert.ok(covers("README.md", "tests/v4-http-recipe.test.ts"));
	assert.ok(covers("README.md", "tests/v4-release-plan.test.ts", "repository README"));
	assert.equal(covers("README.md", "tests/v4-release-plan.test.ts"), false);
	assert.equal(covers("README.md", "tests/v4-core.test.ts"), false);

	// These pages need only the docs job.
	for (const page of [
		"README.md",
		"docs/HTTP_API_EXAMPLES.md",
		"docs/site/fact-schemas.mdx",
		"docs/site/getting-started.mdx",
		"docs/site/recipes/http-authorization.mdx",
	]) {
		const scope = select([page], policy, manifests);
		assert.deepEqual(scope.selected, ["scripts/docs"], page);
		assert.equal(scope.docs, true, page);
		assert.equal(scope.core, false, page);
	}
	// The developer lab builds its package picker from this page.
	const installation = select(["docs/site/installation.mdx"], policy, manifests);
	assert.deepEqual([...installation.selected].sort(), ["examples/developer-lab", "scripts/docs"]);
	assert.equal(installation.docs, true);
	assert.equal(installation.core, false);
});

test("a guide that the developer lab links to is checked by the docs job alone", () => {
	const { scope } = planned(["docs/site/hono.mdx"]);
	assert.deepEqual(scope.selected, ["scripts/docs"]);
	assert.equal(scope.docs, true);
	const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)));
	assert.match(scripts["check:docs"], /bun test [^&]*scripts\/docs\/developer-lab\.test\.ts/);
	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	const docsJob = workflow.slice(
		workflow.indexOf("\n  docs:\n"),
		workflow.indexOf("\n  runtimes:\n"),
	);
	assert.match(docsJob, /\n {8}bun run check:docs\n/);
});

test("every input of the developer lab runs its checks and browser tests", () => {
	const lab = "examples/developer-lab";
	for (const path of [
		`${lab}/src/app.ts`,
		`${lab}/e2e/lab.spec.ts`,
		"src/authorizer.ts",
		"packages/ai/src/engine.ts",
		"packages/mcp/src/index.ts",
		"packages/tanstack-ai/src/index.ts",
		"packages/vercel-ai-sdk/src/index.ts",
		// The package picker checks its imports against the exports of these.
		"packages/client/src/index.ts",
		"packages/migrate/src/index.ts",
		"packages/query-postgres/src/index.ts",
		"packages/react/src/index.ts",
		"packages/server/src/index.ts",
		"packages/sharing-postgres/src/index.ts",
		"packages/sharing-sqlite/src/index.ts",
		"packages/better-auth/src/core.ts",
		".github/ci/release-inventory.json",
		"docs/site/installation.mdx",
		"docs/assets/rolebook-mark-on-light.svg",
		"LICENSE",
		"NOTICE",
	]) {
		const { scope } = planned([path]);
		assert.ok(scope.selected.includes(lab), path);
		assert.equal(scope.g15, true, path);
	}
});

test("both workspace routes run the browser tests of React and the developer lab", () => {
	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	const jobText = (name, next) =>
		workflow.slice(workflow.indexOf(`\n  ${name}:\n`), workflow.indexOf(`\n  ${next}:\n`));
	const stepOf = (job, name) => {
		const start = job.indexOf(`- name: ${name}\n`);
		assert.notEqual(start, -1, name);
		return job.slice(start).split("\n    - name: ")[0];
	};
	const core = jobText("verify-core", "verify-consumers");
	const shards = jobText("verify-workspaces", "decision-service-container");
	for (const { directory, workspace, output, browser, tests } of [
		{
			directory: "packages/react",
			workspace: "@rolebook/react",
			output: "has_react",
			browser: "Install Playwright Chromium for @rolebook/react",
			tests: "Browser-test the @rolebook/react sharing demo",
		},
		{
			directory: "examples/developer-lab",
			workspace: "@rolebook/example-developer-lab",
			output: "has_lab",
			browser: "Install Playwright Chromium for the developer lab",
			tests: "Browser-test the developer lab",
		},
	]) {
		// Full runs and g6 use the workspace shards. Other selections run in verify-core.
		const selected = `needs.affected.outputs.g6 != 'true' && needs.affected.outputs.full != 'true' && contains(fromJSON(needs.affected.outputs.selected), '${directory}')`;
		for (const [job, verify, condition] of [
			[core, "Verify selected workspaces", selected],
			[shards, "Verify workspaces", `steps.plan.outputs.${output} == 'true'`],
		]) {
			for (const name of [browser, tests]) {
				const step = stepOf(job, name);
				assert.ok(step.includes(`if: \${{ ${condition} }}`), name);
				assert.ok(step.includes(`working-directory: ${directory}\n`), name);
			}
			assert.ok(
				stepOf(job, browser).includes("bunx --no-install playwright install --with-deps chromium"),
				browser,
			);
			assert.match(stepOf(job, tests), /\n {6}run: bun run test:e2e\n/, tests);
			// The workspace step builds what the browser opens.
			const order = [verify, browser, tests].map((name) => job.indexOf(`- name: ${name}\n`));
			assert.deepEqual(
				order,
				[...order].sort((a, b) => a - b),
			);
		}
		assert.ok(
			stepOf(shards, "Plan workspace shard").includes(
				`"${output}=" + plan.selected.includes("${workspace}")`,
			),
			output,
		);
		const { scripts } = JSON.parse(
			readFileSync(new URL(`../../${directory}/package.json`, import.meta.url), "utf8"),
		);
		assert.match(scripts["test:e2e"], /\bplaywright test\b/, directory);
	}
});

test("only the Teams test files that the testkit's acceptance test requires select the testkit", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const teams = select(["packages/teams/src/index.ts"], policy, manifests);
	assert.ok(teams.selected.includes("packages/teams"));
	assert.equal(teams.selected.includes("packages/sharing-testkit"), false);
	// A rename reports the old path too.
	for (const path of [
		"packages/teams/tests/lineage-hops.integration.test.ts",
		"packages/teams/tests/lineage-hops.postgres.integration.test.ts",
	]) {
		assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
		const scope = select([path], policy, manifests);
		assert.equal(scope.g8, true, path);
		for (const folder of teams.selected) assert.ok(scope.selected.includes(folder), folder);
		assert.ok(scope.selected.includes("packages/sharing-testkit"), path);
	}
});

test("code owners cover the release scripts, root manifests and trust-boundary packages", () => {
	const owned = readFileSync(new URL("../CODEOWNERS", import.meta.url), "utf8")
		.split("\n")
		.filter((line) => line.startsWith("/"))
		.map((line) => line.split(" ")[0]);
	for (const path of [
		"/scripts/release/",
		"/.changeset/config.json",
		"/.changeset/changelog.ts",
		"/package.json",
		"/bun.lock",
		"/packages/ai/",
		"/packages/better-auth/",
		"/packages/cli/",
		"/packages/client/",
		"/packages/mcp/",
		"/packages/migrate/",
		"/packages/query-postgres/",
		"/packages/scalars-p1/",
		"/packages/tanstack-ai/",
		"/packages/teams/",
		"/packages/vercel-ai-sdk/",
		"/skills/",
	])
		assert.ok(owned.includes(path), path);
});

test("every oxlint run in CI and the root scripts fails on warnings", () => {
	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)));
	const runs = [...workflow.split("\n"), ...Object.values(scripts)].filter((line) =>
		/\boxlint --/.test(line),
	);
	assert.ok(runs.length >= 4, "expected the check, check:fix and both CI lint steps");
	for (const run of runs) assert.match(run, /\boxlint (--fix )?--deny-warnings\b/, run);
});

test("SDK and example edits select only their language, while wire changes select all", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const language of ["python", "go", "rust"]) {
		for (const path of [
			`sdks/${language}/client.source`,
			...(language === "rust"
				? [
						`sdks/rust/Cargo.toml`,
						`sdks/rust/Cargo.lock`,
						`examples/http/rust/Cargo.toml`,
						`examples/http/rust/Cargo.lock`,
						`examples/http/rust/src/main.rs`,
					]
				: [`examples/http/${language}/main.source`]),
		]) {
			const scope = select([path], policy, manifests);
			assert.equal(scope[`sdk_${language}`], true, path);
			for (const other of ["python", "go", "rust"])
				if (other !== language) assert.equal(scope[`sdk_${other}`], false, path);
			assert.equal(scope.g1, false, path);
			assert.equal(scope.g15, false, path);
			assert.equal(scope.docs, false, path);
		}
	}
	for (const path of [
		"src/authorizer.ts",
		"packages/sharing/src/access.ts",
		"packages/http/openapi.json",
		"packages/server/src/handler.ts",
		"sdks/tests/run.py",
	]) {
		const scope = select([path], policy, manifests);
		assert.equal(scope.sdk_python, true, path);
		assert.equal(scope.sdk_go, true, path);
		assert.equal(scope.sdk_rust, true, path);
	}
	// Only the SDK jobs build and run the consumer programs of the published check.
	for (const [file, language] of [
		["python/main.py", "python"],
		["python/installed.py", "python"],
		["go/main.go", "go"],
		["rust/main.rs", "rust"],
	]) {
		const path = `scripts/release/published/consumer/${file}`;
		const scope = select([path], policy, manifests);
		for (const sdk of ["python", "go", "rust"])
			assert.equal(scope[`sdk_${sdk}`], sdk === language, path);
	}
	assert.equal(select(null, policy, manifests).sdk_python, true);
	assert.equal(select(null, policy, manifests).sdk_go, true);
	assert.equal(select(null, policy, manifests).sdk_rust, true);
});
test("a SQLite driver change also runs the PostgreSQL checks that load its sources", () => {
	// packages/sharing-postgres/tests/cross-driver-named-queries.integration.test.ts loads the SQLite
	// driver's sources at run time, so no manifest edge connects the two packages.
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const scope = select(["packages/sharing-sqlite/src/authorized-queries.ts"], policy, manifests);
	assert.ok(scope.selected.includes("packages/sharing-sqlite"));
	assert.ok(scope.selected.includes("packages/sharing-postgres"));
	assert.equal(scope.g9, true);
	assert.equal(scope.postgres, true);
});

test("the scalar boundary selects both consumers and their documentation", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const path of [
		"packages/scalars-p1/src/number.ts",
		"packages/scalars-p1/fixtures/p1-v1.json",
	]) {
		const scope = select([path], policy, manifests);
		for (const directory of [
			"packages/scalars-p1",
			"packages/decision-service",
			"packages/offline",
			"scripts/docs",
		])
			assert.ok(scope.selected.includes(directory), `${path} selects ${directory}`);
		assert.equal(scope.g15, true);
		assert.equal(scope.docs, true);
	}
	for (const directory of ["packages/decision-service", "packages/offline"]) {
		const scope = select([`${directory}/src/index.ts`], policy, manifests);
		assert.ok(scope.selected.includes(directory));
		assert.equal(scope.docs, true);
		assert.equal(scope.g15, true);
	}
});

test("an AI package change selects its adapters, the mixed tests, the CLI and PostgreSQL", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const adapters = ["packages/mcp", "packages/tanstack-ai", "packages/vercel-ai-sdk"];
	const shared = ["packages/ai-integration", "packages/cli", "scripts/docs"];
	const ai = [...adapters, "packages/ai", ...shared];
	const selected = (path) => {
		const scope = select([path], policy, manifests);
		assert.equal(scope.postgres, true, path);
		assert.equal(scope.g15, true, path);
		return scope.selected.filter((folder) => ai.includes(folder)).sort();
	};
	// The engine, and each package whose behaviour the guards depend on.
	for (const folder of ["ai", "guardrails", "sharing", "sharing-postgres"])
		assert.deepEqual(selected(`packages/${folder}/src/index.ts`), [...ai].sort(), folder);
	// An adapter does not select another adapter.
	for (const adapter of adapters)
		assert.deepEqual(selected(`${adapter}/src/index.ts`), [adapter, ...shared].sort(), adapter);
	assert.deepEqual(selected("packages/ai-integration/tests/adapters.test.ts"), [
		"packages/ai-integration",
	]);
	// The private tests load built packages, so even their type check waits for those builds.
	const tasks = JSON.parse(readFileSync(new URL("./workspace-tasks.json", import.meta.url)));
	assert.ok(tasks.devBuild.includes("@rolebook/ai-integration"));
});

test("spec edits stay docs-only while sharing-testkit tests select sharing-testkit", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const path of [
		"docs/specs/access-page-consistency-2026-11-12.md",
		"docs/decisions/relationship-semantics-2026-11.md",
	]) {
		const scope = select([path], policy, manifests);
		assert.deepEqual(scope.selected, ["scripts/docs"], path);
	}
	const testkit = select(
		["packages/sharing-testkit/tests/access-page-consistency.test.ts"],
		policy,
		manifests,
	);
	assert.ok(testkit.selected.includes("packages/sharing-testkit"));
	assert.equal(testkit.g8, true);
});

test("Sharing PostgreSQL and Better Auth selections run in the sharded workspace jobs", () => {
	// A selected-workspace run verifies its workspaces one after another in one job. Better Auth alone
	// took up to 40 minutes there, and a sharing-postgres change selects both. g6 sends such
	// selections to the sharded workspace jobs instead.
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const sharing = select(
		[
			"packages/sharing-testkit/prototypes/access-page-consistency/contract.ts",
			"packages/sharing-postgres/tests/access-page-consistency.integration.test.ts",
		],
		policy,
		manifests,
	);
	assert.ok(sharing.selected.includes("packages/sharing-postgres"));
	assert.ok(sharing.selected.includes("packages/better-auth"));
	assert.equal(sharing.full, false);
	assert.equal(sharing.g6, true);
	assert.equal(sharing.g15, true);
	assert.equal(sharing.postgres, true);
	const query = select(["packages/query-postgres/src/index.ts"], policy, manifests);
	assert.deepEqual(query.selected, [
		"examples/developer-lab",
		"packages/query-postgres",
		"scripts/docs",
	]);
	assert.equal(query.full, false);
	assert.equal(query.g6, false);
	assert.equal(query.g15, true);
	assert.equal(query.postgres, true);
});

test("the ROLEBOOK-184 experiment runs for every file it depends on, and not for Sharing changes", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const directory = "experiments/rolebook-184";
	const manifest = "packages/sharing-testkit/fixtures/decision-contract-v1/manifest.json";
	const patched = [
		"src/internal/derived-authorizer.ts",
		"src/internal/derived-point.ts",
		"src/internal/derived-values.ts",
		"tests/v4-derived-point.test.ts",
	];
	// The experiment may use Core but not edit it: the patch creates these files and does nothing else.
	const assertOnlyCreates = (patch) => {
		// Git reads the whole patch, including a hunk without a `diff --git` line.
		const report = (...flags) =>
			execFileSync("git", ["apply", ...flags, patch], { encoding: "utf8" });
		const files = report("--numstat", "-z").split("\0");
		assert.equal(files.pop(), "");
		assert.deepEqual(files.map((line) => line.replace(/^\d+\t0\t/, "")).sort(), patched);
		assert.deepEqual(
			report("--summary").trimEnd().split("\n").sort(),
			patched.map((path) => ` create mode 100644 ${path}`),
		);
		for (const path of patched) assert.equal(existsSync(path), false, `the patch edits ${path}`);
	};
	assertOnlyCreates(`${directory}/derived-point.patch`);
	const scratch = mkdtempSync(join(tmpdir(), "rolebook-patch-"));
	try {
		const [first, second, third] = readFileSync("src/authoring.ts", "utf8").split("\n");
		const edited = join(scratch, "edited.patch");
		const hunk = [
			"--- a/src/authoring.ts",
			"+++ b/src/authoring.ts",
			"@@ -1,3 +1,4 @@",
			"+// review marker",
			` ${first}`,
			` ${second}`,
			` ${third}`,
			"",
		].join("\n");
		writeFileSync(edited, readFileSync(`${directory}/derived-point.patch`, "utf8") + hunk);
		execFileSync("git", ["apply", "--check", edited]);
		assert.throws(() => assertOnlyCreates(edited), { code: "ERR_ASSERTION" });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	const { core } = JSON.parse(readFileSync(manifest, "utf8"));
	assert.ok(core.sourceFiles.length > 0);
	for (const path of [
		`${directory}/derived-point.patch`,
		`${directory}/reproduce.ts`,
		`${directory}/README.md`,
		"experiments/reproducer.ts",
		...patched,
		...core.sourceFiles.map((file) => file.path),
		"tests/rolebook-baseline/strict-cases.mjs",
		"tests/rolebook-baseline/strict-cases.json",
		"packages/sharing-testkit/prototypes/decision-contract/generate.ts",
		"package.json",
		"bun.lock",
		"bunfig.toml",
		"tsconfig.build.json",
		".github/workflows/ci.yml",
		".github/scripts/runtime-check.ts",
	])
		assert.equal(select([path], policy, manifests).experiment_184, true, path);
	assert.equal(select(null, policy, manifests).experiment_184, true);

	// Its own job lints, type-checks and reproduces it. An experiments-only change needs no other
	// job than the four experiments.
	const only = select([`${directory}/reproduce.ts`], policy, manifests);
	assert.deepEqual(only.selected, ["experiments"]);
	assert.equal(only.paths, "experiments");
	const selectedGroups = Object.keys(policy.groups).filter((group) => only[group]);
	assert.deepEqual(selectedGroups, [
		"experiment_184",
		"experiment_206",
		"experiment_230",
		"experiment_workflow",
	]);

	// Every Sharing change selects sharing-testkit as a dependent. Only its own files count here.
	for (const path of [
		"packages/sharing/src/index.ts",
		"packages/sharing-sqlite/src/index.ts",
		"packages/sharing-postgres/src/index.ts",
		"docs/MAINTAINING.md",
	])
		assert.equal(select([path], policy, manifests).experiment_184, false, path);
	const testkit = select([manifest], policy, manifests);
	assert.ok(testkit.selected.includes("packages/sharing-testkit"));
	assert.equal(testkit.g8, true);

	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	assert.match(
		workflow,
		/\n {6}experiment_184: \$\{\{ steps\.scope\.outputs\.experiment_184 \}\}\n/,
	);
	const job = workflow.slice(
		workflow.indexOf("\n  experiment-184:\n"),
		workflow.indexOf("\n  # Applies the unpublished ROLEBOOK-206 patch"),
	);
	assert.match(job, /\n {4}if: \$\{\{ needs\.affected\.outputs\.experiment_184 == 'true' \}\}\n/);
	assert.match(job, /oxlint --deny-warnings --report-unused-disable-directives experiments\n/);
	assert.match(job, /oxfmt --check experiments\n/);
	assert.match(job, /bun run typecheck:tests\n/);
	assert.match(job, /run: bun experiments\/rolebook-184\/reproduce\.ts$/);
	const runtimes = workflow.slice(workflow.indexOf("\n  runtimes:\n"));
	assert.ok(runtimes.includes(`selected != '${JSON.stringify(only.selected)}' }}`));
	const gate = workflow.slice(workflow.indexOf("\n  ci-ok:\n"));
	assert.match(gate, /\n {4}- experiment-184\n/);
});

test("typed policy acceptance fixtures select the core tests and the format check", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const path of [
		"verification/acceptance/invoice.json",
		"verification/acceptance/cases/inv90.json",
		"verification/acceptance/vectors/enabled/program.json",
		"verification/acceptance/README.md",
		"tests/v4-typed-fixtures.test.ts",
	]) {
		const scope = select([path], policy, manifests);
		assert.equal(scope.full, false, path);
		// core runs tests/v4-*.test.ts; paths are what oxlint and oxfmt read.
		assert.equal(scope.core, true, path);
		assert.ok(scope.paths.split(" ").includes(path.split("/")[0]), path);
	}
});

test("the ROLEBOOK-206 experiment runs on PostgreSQL for every file its patch touches", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const patch = readFileSync("experiments/rolebook-206/prepared-catalog.patch", "utf8");
	const patched = [...patch.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((match) => match[1]);
	assert.ok(patched.includes("packages/query-postgres/src/catalog.ts"));
	for (const path of [...patched, "experiments/rolebook-206/reproduce.ts", "src/index.ts"])
		assert.equal(select([path], policy, manifests).experiment_206, true, path);
	assert.equal(select(null, policy, manifests).experiment_206, true);
	for (const path of ["packages/sharing/src/index.ts", "docs/MAINTAINING.md"])
		assert.equal(select([path], policy, manifests).experiment_206, false, path);

	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	assert.match(
		workflow,
		/\n {6}experiment_206: \$\{\{ steps\.scope\.outputs\.experiment_206 \}\}\n/,
	);
	const job = workflow.slice(
		workflow.indexOf("\n  experiment-206:\n"),
		workflow.indexOf("\n  # Checks the committed ROLEBOOK-230 records"),
	);
	assert.match(job, /\n {4}if: \$\{\{ needs\.affected\.outputs\.experiment_206 == 'true' \}\}\n/);
	assert.match(job, /\n {8}image: postgres:18-alpine@sha256:/);
	assert.match(job, /run: bun experiments\/rolebook-206\/reproduce\.ts$/);
	const gate = workflow.slice(workflow.indexOf("\n  ci-ok:\n"));
	assert.match(gate, /\n {4}- experiment-206\n/);
});

test("the ROLEBOOK-230 experiment runs on PostgreSQL for every file its patch touches", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const patch = readFileSync("experiments/rolebook-230/catalog-access.patch", "utf8");
	const patched = [...patch.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((match) => match[1]);
	assert.ok(patched.includes("packages/query-postgres/src/catalog.ts"));
	for (const path of [
		...patched,
		"experiments/rolebook-230/reproduce.ts",
		"experiments/rolebook-230/plan.ts",
		"experiments/rolebook-230/README.md",
		"experiments/rolebook-230/evidence.ts",
		"experiments/rolebook-230/evidence.test.ts",
		"experiments/rolebook-230/evidence.json",
		"experiments/rolebook-230/evidence.log",
		"experiments/rolebook-230/profile.json",
		"experiments/rolebook-230/profile.log",
		"experiments/rolebook-206/prepared-catalog.patch",
		"src/index.ts",
	])
		assert.equal(select([path], policy, manifests).experiment_230, true, path);
	assert.equal(select(null, policy, manifests).experiment_230, true);
	for (const path of ["packages/sharing/src/index.ts", "docs/MAINTAINING.md"])
		assert.equal(select([path], policy, manifests).experiment_230, false, path);

	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	assert.match(
		workflow,
		/\n {6}experiment_230: \$\{\{ steps\.scope\.outputs\.experiment_230 \}\}\n/,
	);
	const job = workflow.slice(
		workflow.indexOf("\n  experiment-230:\n"),
		workflow.indexOf("\n  experiment-workflow:\n"),
	);
	assert.match(job, /\n {4}if: \$\{\{ needs\.affected\.outputs\.experiment_230 == 'true' \}\}\n/);
	assert.match(job, /\n {8}image: postgres:18-alpine@sha256:/);
	assert.match(job, /run: bun experiments\/rolebook-230\/reproduce\.ts$/m);
	assert.match(job, /ROLEBOOK_POSTGRES_MAINTENANCE_URL=postgresql:\/\/rolebook_bootstrap:/);
	const gate = workflow.slice(workflow.indexOf("\n  ci-ok:\n"));
	assert.match(gate, /\n {4}- experiment-230\n/);
});

test("the Workflow experiment runs for the example it uses, and stays outside the workspaces", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const directory = "experiments/workflow-authorization";
	for (const path of [
		`${directory}/package.json`,
		`${directory}/bun.lock`,
		`${directory}/workflows/rename-page.ts`,
		"examples/sharing-hono-sqlite/src/agent-runs/tools.ts",
		"packages/sharing/src/agent-runs.ts",
		"packages/sharing-sqlite/src/protected-authority.ts",
		"src/index.ts",
	])
		assert.equal(select([path], policy, manifests).experiment_workflow, true, path);
	assert.equal(select(null, policy, manifests).experiment_workflow, true);
	for (const path of ["packages/query-postgres/src/index.ts", "docs/MAINTAINING.md"])
		assert.equal(select([path], policy, manifests).experiment_workflow, false, path);
	const { workspaces } = JSON.parse(readFileSync("package.json", "utf8"));
	assert.ok(workspaces.every((pattern) => !pattern.startsWith("experiments")));
	assert.doesNotMatch(readFileSync("bun.lock", "utf8"), /"@workflow\/core"/);

	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	assert.match(
		workflow,
		/\n {6}experiment_workflow: \$\{\{ steps\.scope\.outputs\.experiment_workflow \}\}\n/,
	);
	const job = workflow.slice(
		workflow.indexOf("\n  experiment-workflow:\n"),
		workflow.indexOf("\n  verify:\n"),
	);
	assert.match(
		job,
		/\n {4}if: \$\{\{ needs\.affected\.outputs\.experiment_workflow == 'true' \}\}\n/,
	);
	assert.match(
		job,
		/working-directory: experiments\/workflow-authorization\n {6}run: bun run verify$/,
	);
	const gate = workflow.slice(workflow.indexOf("\n  ci-ok:\n"));
	assert.match(gate, /\n {4}- experiment-workflow\n/);
});

test("the Hono Workers example runs in workerd for example, Core and full changes only", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	// The step's condition in ci.yml, which runs inside a job that needs core or g15.
	const runs = (paths) => {
		const scope = select(paths, policy, manifests);
		return (
			(scope.core || scope.g15) &&
			scope.core &&
			(scope.selected.includes(".") || scope.paths.split(" ").includes("examples"))
		);
	};
	for (const path of [
		"examples/hono-workers/src/app.ts",
		"examples/hono-workers/src/index.ts",
		"examples/hono-workers/wrangler.jsonc",
		"examples/hono-workers/tests/workerd.node.mjs",
		"src/authorizer.ts",
		"src/middleware/hono.ts",
		"package.json",
		"bun.lock",
		".github/workflows/ci.yml",
	])
		assert.equal(runs([path]), true, path);
	assert.equal(
		runs(["packages/sharing-postgres/src/index.ts", "examples/hono-workers/src/app.ts"]),
		true,
		"PostgreSQL plus example change",
	);
	assert.equal(runs(null), true, "manual full run");
	for (const path of [
		"docs/site/recipes/hono-workers.mdx",
		"docs/RUNTIME_SUPPORT.md",
		"README.md",
		"packages/react/src/index.ts",
		"packages/query-postgres/src/index.ts",
		"examples/sharing-hono-sqlite/src/app.ts",
		"examples/tanstack-start/src/server.ts",
		"examples/nextjs-app-router/lib/documents.ts",
		"examples/ai-agent/src/agent.ts",
		"examples/developer-lab/src/app.ts",
		"examples/http/python/main.py",
		"sdks/go/client.go",
		"tests/v4-a.test.ts",
	])
		assert.equal(runs([path]), false, path);
	// core and g6 alone are not enough: a sharing-postgres change sets both without selecting the root or examples.
	const postgres = select(["packages/sharing-postgres/src/index.ts"], policy, manifests);
	assert.equal(postgres.core, true);
	assert.equal(postgres.g6, true);
	assert.equal(runs(["packages/sharing-postgres/src/index.ts"]), false);

	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	const job = workflow.slice(
		workflow.indexOf("\n  verify-core:\n"),
		workflow.indexOf("\n  verify-consumers:\n"),
	);
	const at = (text) => {
		const index = job.indexOf(text);
		assert.notEqual(index, -1, text);
		return index;
	};
	const step = at("- name: Test the Hono Workers example in local workerd\n");
	assert.ok(at("- name: Build from a clean output directory\n") < step, "Core is built first");
	assert.ok(at("\n      id: node_floor\n") < step, "the Node floor is installed first");
	const text = job.slice(step, job.indexOf("\n    - name: ", step));
	assert.match(text, /\n {8}FLOOR_NODE: \$\{\{ steps\.node_floor\.outputs\.path \}\}\n/);
	assert.match(
		text,
		/\n {8}"\$FLOOR_NODE" --test examples\/hono-workers\/tests\/workerd\.node\.mjs\n/,
	);
	assert.match(
		text,
		/\n {6}if: \$\{\{ needs\.affected\.outputs\.core == 'true' && contains\(fromJSON\(needs\.affected\.outputs\.selected\), '\.'\) \|\| needs\.affected\.outputs\.core == 'true' && contains\(format\(' \{0\} ', needs\.affected\.outputs\.paths\), ' examples '\) \}\}(\n|$)/,
	);
});

test("decision-service image, probe and conformance corpus changes select the container check", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	for (const path of [
		"packages/decision-service/Dockerfile",
		"packages/decision-service/Dockerfile.dockerignore",
		"packages/decision-service/container/healthcheck.mjs",
		"packages/decision-service/src/server/main.ts",
		"packages/decision-service/tests/fixtures/container/decision-service.mjs",
		"packages/scalars-p1/src/number.ts",
		"sdks/conformance/decision-service-v1.json",
		"src/authorizer.ts",
	]) {
		const scope = select([path], policy, manifests);
		assert.equal(scope.decision_service, true, path);
		assert.equal(scope.g15, true, path);
	}
	for (const path of [
		"sdks/python/src/rolebook/decisions.py",
		"docs/site/getting-started.mdx",
		"packages/sharing-workos/src/index.ts",
		"docs/MAINTAINING.md",
	])
		assert.equal(select([path], policy, manifests).decision_service, false, path);
	assert.equal(select(null, policy, manifests).decision_service, true);

	const workflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");
	assert.match(
		workflow,
		/\n {6}decision_service: \$\{\{ steps\.scope\.outputs\.decision_service \}\}\n/,
	);
	const job = workflow.slice(
		workflow.indexOf("\n  decision-service-container:\n"),
		workflow.indexOf("\n  verify:\n"),
	);
	assert.match(job, /\n {4}if: \$\{\{ needs\.affected\.outputs\.decision_service == 'true' \}\}\n/);
	assert.match(job, /docker build [^\n]*-f packages\/decision-service\/Dockerfile/);
	assert.match(job, /container-smoke\.sh "\$IMAGE"/);
	assert.match(job, /\n {6}if: \$\{\{ always\(\) \}\}\n/);
	const verify = workflow.slice(workflow.indexOf("\n  verify:\n"));
	assert.match(verify, /\n {4}- decision-service-container\n/);
});

const ciWorkflow = readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8");

const projectPolicy = () =>
	JSON.parse(readFileSync(new URL("./affected.json", import.meta.url), "utf8"));

function projectScope(paths, policy = projectPolicy()) {
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	return select(paths, policy, manifests);
}

function workflowJob(id) {
	const start = ciWorkflow.indexOf(`\n  ${id}:\n`);
	assert.notEqual(start, -1, `ci.yml defines ${id}`);
	const rest = ciWorkflow.slice(start + 1);
	const end = rest.slice(1).search(/^ {2}[a-z0-9-]+:$/m);
	return end === -1 ? rest : rest.slice(0, end + 1);
}

/** Evaluates the subset of GitHub expressions ci.yml's conditions use, and refuses any other. */
function holds(expression, scope) {
	const output = (name) => {
		assert.ok(
			ciWorkflow.includes(`\n      ${name}: \${{ steps.scope.outputs.${name} }}\n`),
			`the affected job publishes ${name}`,
		);
		assert.notEqual(scope[name], undefined, `affected.mjs computes ${name}`);
		return typeof scope[name] === "object" ? JSON.stringify(scope[name]) : String(scope[name]);
	};
	const term = (text) => {
		const compare = /^needs\.affected\.outputs\.(\w+) (==|!=) '([^']*)'$/.exec(text);
		if (compare) return (output(compare[1]) === compare[3]) === (compare[2] === "==");
		const contains = /^contains\(fromJSON\(needs\.affected\.outputs\.selected\), '([^']+)'\)$/.exec(
			text,
		);
		if (contains) return JSON.parse(output("selected")).includes(contains[1]);
		const containsPath =
			/^contains\(format\(' \{0\} ', needs\.affected\.outputs\.paths\), ' ([^']+) '\)$/.exec(text);
		if (containsPath) return ` ${output("paths")} `.includes(` ${containsPath[1]} `);
		const literal = /^'([^']*)'$/.exec(text);
		if (literal) return literal[1] !== "";
		throw new Error(`Unsupported condition: ${text}`);
	};
	return expression.split(" || ").some((any) => any.split(" && ").every(term));
}

/** The gated jobs and the verify-core steps that ci.yml runs for a selection. */
function planned(paths, policy) {
	const scope = projectScope(paths, policy);
	const jobs = {};
	for (const id of [
		"verify-core",
		"verify-consumers",
		"verify-workspaces-postgres",
		"verify-workspaces",
		"decision-service-container",
		"runtimes",
		"sdk-python",
		"sdk-go",
		"sdk-rust",
	]) {
		const condition = /^ {4}if: \$\{\{ (.+) \}\}$/m.exec(workflowJob(id))?.[1];
		assert.ok(condition, `${id} has a condition`);
		jobs[id] = holds(condition, scope);
	}
	const core = workflowJob("verify-core");
	const steps = new Set();
	for (const step of core
		.slice(core.indexOf("\n    steps:\n"))
		.split(/^ {4}- /m)
		.slice(1)) {
		const name = /^name: "?([^"\n]+)/.exec(step)?.[1];
		assert.ok(name, "every verify-core step is named");
		const condition = /^ {6}if: \$\{\{ (.+) \}\}$/m.exec(step)?.[1];
		if (condition === undefined || holds(condition, scope)) steps.add(name);
	}
	const image = /^ {6}postgres:\n[\s\S]*?^ {8}image: \$\{\{ (.+) \}\}$/m.exec(core)?.[1];
	assert.ok(image, "verify-core declares a conditional PostgreSQL service");
	return { scope, jobs, steps, postgresService: holds(image, scope) };
}

const rootCoreSteps = [
	"Install the pinned npm",
	"Verify manifest and lockfile metadata",
	"Type-check source",
	"Build from a clean output directory",
	"Type-check examples and tests against the build",
	"Install the hash-checked Node floor",
	"Run core tests and enforce coverage thresholds",
	"Run the Hono tests on the oldest supported Hono 4",
];
const affectedLint = "Check formatting and lint \\xB7 affected 1";

function assertCoreOnly(paths, lintPaths) {
	const label = paths.join(" ");
	const { scope, jobs, steps } = planned(paths);
	for (const key of ["full", "root", "dependencies", "g1", "g6", "g15", "postgres"])
		assert.equal(scope[key], false, `${label}: ${key}`);
	assert.equal(scope.core, true, label);
	for (const [id, runs] of Object.entries(jobs))
		assert.equal(runs, id === "verify-core", `${label}: ${id}`);
	for (const step of rootCoreSteps) assert.ok(steps.has(step), `${label}: ${step}`);
	assert.ok(steps.has(affectedLint), label);
	assert.ok(!steps.has("Verify selected workspaces"), label);
	assert.deepEqual(scope.paths.split(" ").sort(), [...lintPaths].sort(), label);
	// These two read core-only paths outside verify-core.
	assert.equal(scope.experiment_184, true, label);
	assert.match(
		workflowJob("authoring-operators"),
		/\n {4}if: \$\{\{ needs\.affected\.outputs\.core == 'true' \}\}\n/,
	);
	return scope;
}

test("release tooling, its tests, docs and changesets run only the core and docs checks", () => {
	// The shape of pull requests #99 and #102, which ran every workspace shard for nothing.
	const scope = assertCoreOnly(
		[
			".changeset/quiet-pans-retry.md",
			"docs/RELEASING.md",
			"scripts/release/io.ts",
			"scripts/release/policy.ts",
			"scripts/release/registry.ts",
			"tests/v4-release-orchestration.test.ts",
			"tests/v4-release-rehearsal.test.ts",
		],
		["scripts/docs", "scripts/release", "tests"],
	);
	assert.deepEqual(scope.selected, ["scripts/docs"]);
	assert.equal(scope.docs, true);
});

test("shared SDK checks keep core coverage and run all SDK consumers", () => {
	for (const file of ["container/stage.py", "contract.ts", "sdk-checks.ts"]) {
		const path = `scripts/release/published/${file}`;
		assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
		const { scope, jobs, steps } = planned([path]);
		assert.equal(scope.core, true);
		assert.equal(scope.experiment_184, true);
		assert.equal(jobs["verify-core"], true);
		assert.ok(steps.has("Run core tests and enforce coverage thresholds"));
		assert.equal(jobs["sdk-python"], true);
		assert.equal(jobs["sdk-go"], true);
		assert.equal(jobs["sdk-rust"], true);
		assert.deepEqual(scope.selected, ["sdks/go", "sdks/python", "sdks/rust"]);
	}
	assertCoreOnly(["scripts/release/published/container/process.ts"], ["scripts/release"]);
});

test("each core-only path runs the core checks and lints itself", () => {
	for (const [path, lintPath] of [
		["scripts/release/install-audit.sh", "scripts/release"],
		["tests/v4-principals.test.ts", "tests"],
		["tests/rolebook-baseline/precedence.mjs", "tests"],
		["tests/fixtures/package.json", "tests"],
		["tests/hono4-cell/loaded.test.ts", "tests"],
		["examples/http-hono.ts", "examples"],
		["examples/acl.ts", "examples"],
		["examples/authoring.ts", "examples"],
		["examples/workspace-3-role.config.ts", "examples"],
		["examples/http/FRAMEWORK_RECIPES.md", "examples/http/FRAMEWORK_RECIPES.md"],
		["examples/hono-workers/src/index.ts", "examples"],
		["examples/hono-workers/package.json", "examples"],
		["typecheck/v4-public-interface.ts", "typecheck"],
		["tsconfig.examples.json", "tsconfig.examples.json"],
		["tsconfig.tests.json", "tsconfig.tests.json"],
		[".changeset/changelog.ts", ".changeset/changelog.ts"],
		[".changeset/config.json", ".changeset/config.json"],
		[".github/ISSUE_TEMPLATE/bug_report.yml", ".github/ISSUE_TEMPLATE/bug_report.yml"],
		[".github/ISSUE_TEMPLATE/config.yml", ".github/ISSUE_TEMPLATE/config.yml"],
		[".github/ISSUE_TEMPLATE/feature_request.yml", ".github/ISSUE_TEMPLATE/feature_request.yml"],
	])
		assert.deepEqual(assertCoreOnly([path], [lintPath]).selected, [], path);
});

test("ancestor native configs under examples select their SDKs and unknown files under examples/http fail closed", () => {
	for (const [path, sdk] of [
		["examples/http/.cargo/config.toml", "sdk-rust"],
		["examples/.cargo/config.toml", "sdk-rust"],
		["examples/Cargo.toml", "sdk-rust"],
		["examples/http/rust-toolchain.toml", "sdk-rust"],
		["examples/rustfmt.toml", "sdk-rust"],
		["examples/.rustfmt.toml", "sdk-rust"],
		["examples/clippy.toml", "sdk-rust"],
		["examples/.clippy.toml", "sdk-rust"],
		["examples/http/rustfmt.toml", "sdk-rust"],
		["examples/http/.rustfmt.toml", "sdk-rust"],
		["examples/http/clippy.toml", "sdk-rust"],
		["examples/http/.clippy.toml", "sdk-rust"],
		["examples/http/go.work", "sdk-go"],
		["examples/go.work", "sdk-go"],
		["examples/http/go.mod", "sdk-go"],
		["examples/http/pyproject.toml", "sdk-python"],
		["examples/conftest.py", "sdk-python"],
	]) {
		const { scope, jobs } = planned([path]);
		assert.equal(scope.core, false, path);
		assert.equal(scope.root, false, path);
		assert.equal(jobs[sdk], true, path);
		assert.equal(jobs["verify-core"], false, path);
	}
	const unknown = planned(["examples/http/unknown.toml"]);
	assert.equal(unknown.scope.root, true);
	assert.equal(unknown.scope.core, true);
	assert.equal(unknown.jobs["verify-workspaces"], true);
	assert.equal(unknown.jobs["verify-workspaces-postgres"], true);
});

test("every exampleBuilds dependency in workspace-tasks.json selects its consumer", () => {
	const tasks = JSON.parse(readFileSync(new URL("./workspace-tasks.json", import.meta.url)));
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const byName = new Map(Object.entries(manifests).map(([folder, pkg]) => [pkg.name, folder]));
	for (const [consumerName, depNames] of Object.entries(tasks.exampleBuilds ?? {})) {
		const consumer = byName.get(consumerName);
		assert.ok(consumer, consumerName);
		for (const depName of depNames) {
			const dep = byName.get(depName);
			assert.ok(dep, depName);
			const scope = select([`${dep}/src/index.ts`, ".changeset/note.md"], policy, manifests);
			assert.ok(
				scope.selected.includes(consumer),
				`${dep} (${depName}) selects ${consumer} (${consumerName})`,
			);
		}
	}
});

test("examples with their own component or SDK input are not core-only", () => {
	const app = planned(["examples/sharing-hono-sqlite/src/app.ts"]);
	assert.deepEqual(app.scope.selected, ["examples/sharing-hono-sqlite"]);
	assert.equal(app.scope.core, false);
	assert.equal(app.jobs["verify-consumers"], true);
	const start = planned(["examples/tanstack-start/src/server.ts"]);
	assert.deepEqual([...start.scope.selected].sort(), ["examples/tanstack-start", "scripts/docs"]);
	assert.equal(start.scope.core, false);
	assert.equal(start.jobs["verify-consumers"], true);
	const next = planned(["examples/nextjs-app-router/lib/documents.ts"]);
	assert.deepEqual(next.scope.selected, ["examples/nextjs-app-router"]);
	assert.equal(next.scope.core, false);
	assert.equal(next.jobs["verify-consumers"], true);
	const agent = planned(["examples/ai-agent/src/agent.ts"]);
	assert.deepEqual(agent.scope.selected, ["examples/ai-agent"]);
	assert.equal(agent.scope.core, false);
	assert.equal(agent.jobs["verify-consumers"], true);
	const lab = planned(["examples/developer-lab/src/app.ts"]);
	assert.deepEqual(lab.scope.selected, ["examples/developer-lab"]);
	assert.equal(lab.scope.core, false);
	assert.equal(lab.jobs["verify-consumers"], true);
	for (const language of ["python", "go", "rust"]) {
		const { scope, jobs } = planned([`examples/http/${language}/main.source`]);
		assert.equal(scope.core, false, language);
		assert.equal(jobs[`sdk-${language}`], true, language);
		assert.equal(jobs["verify-core"], false, language);
	}
});

test("changeset notes and governance files add no code checks", () => {
	const paths = [
		".changeset/quiet-pans-retry.md",
		".changeset/README.md",
		".github/CODEOWNERS",
		".github/PULL_REQUEST_TEMPLATE.md",
		".github/secret_scanning.yml",
	];
	for (const change of [...paths.map((path) => [path]), paths]) {
		const { scope, jobs } = planned(change);
		const label = change.join(" ");
		assert.equal(scope.full, false, label);
		assert.equal(scope.changes, true, label);
		assert.equal(scope.code, false, label);
		assert.equal(scope.core, false, label);
		assert.equal(scope.docs, false, label);
		assert.deepEqual(scope.selected, [], label);
		assert.equal(scope.paths, "", label);
		for (const [id, runs] of Object.entries(jobs)) assert.equal(runs, false, `${label}: ${id}`);
	}
	// A changeset next to a package change adds nothing to what the package selects.
	const source = "packages/offline/src/index.ts";
	assert.deepEqual(
		projectScope([source, ".changeset/quiet-pans-retry.md"]),
		projectScope([source]),
	);
	assert.match(
		workflowJob("changeset-check"),
		/\n {4}if: \$\{\{ github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group' \}\}\n/,
	);
});

test("every other .github path fails closed to a full run", () => {
	for (const path of [
		".github/workflows/ci.yml",
		".github/ci/affected.json",
		".github/ci/affected.mjs",
		".github/scripts/selection.ts",
		".github/fixtures/package-consumers/core.ts",
		".github/dependabot.yml",
		".github/unknown.yml",
		".github/CODEOWNERS.bak",
		".github/ISSUE_TEMPLATE.md",
		".github/ISSUE_TEMPLATE/nested/action.yml",
		".github/ISSUE_TEMPLATE/check.sh",
		".github/ISSUE_TEMPLATE/helper.mjs",
		".github/ISSUE_TEMPLATE/new.yml",
		".github/ISSUE_TEMPLATE/bug_report.yml/extra",
		".github/actions/setup/action.yml",
	])
		for (const paths of [[path], [".github/CODEOWNERS", "scripts/release/io.ts", path]]) {
			const { scope, jobs } = planned(paths);
			assert.equal(scope.full, true, paths.join(" "));
			for (const [id, runs] of Object.entries(jobs)) assert.equal(runs, true, `${path}: ${id}`);
		}
});

test("Core sources, shared configuration and unknown root files select every JavaScript check", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	for (const path of [
		"src/authorizer.ts",
		"package.json",
		"bun.lock",
		"bun.lockb",
		"package-lock.json",
		"tsconfig.json",
		"tsconfig.build.json",
		"bunfig.toml",
		".oxlintrc.json",
		".oxfmtrc.json",
		"turbo.json",
		"unknown.config.ts",
		"scripts/unknown.ts",
		"patches/hono.patch",
		".changeset/unknown.json",
		".changeset/nested/note.md",
		"README.config.ts",
		"LICENSE.js",
		"testsuite/a.ts",
		// The query-testkit tests read this file.
		"tests/rolebook-baseline/precedence.json",
		// The server and better-auth packages run their Hono 4 tests under this file.
		"tests/hono4-cell/preload.ts",
	]) {
		const { scope, jobs } = planned([path]);
		assert.equal(scope.full, false, path);
		for (const folder of policy.workspaces)
			assert.ok(scope.selected.includes(folder), `${path} selects ${folder}`);
		for (const key of ["core", "g6", "g15"]) assert.equal(scope[key], true, `${path}: ${key}`);
		for (const [id, runs] of Object.entries(jobs)) assert.equal(runs, true, `${path}: ${id}`);
	}
});

test("only a change to a comparison with published evidence selects the evidence check", () => {
	const { selected: others, ...root } = projectScope(["verification/unknown.ts"]);
	assert.equal(root.cedar_evidence, false);
	for (const [directory, paths] of Object.entries({
		"verification/comparison/cedar": ["results/summary.md", "results/a/s1-node.jsonl"],
		"verification/comparison/missing-facts": ["results/summary.md", "results/run-1.jsonl"],
	})) {
		for (const path of ["README.md", "report.mjs", ...paths]) {
			const { selected, ...scope } = projectScope([`${directory}/${path}`]);
			assert.equal(scope.cedar_evidence, true, path);
			// Everything an unnamed root file selects still runs.
			assert.deepEqual(selected, [...others, directory].sort(), path);
			for (const group of ["root", "core", "g0", "g6", "g15"])
				assert.equal(scope[group], root[group], `${path}: ${group}`);
		}
		assert.equal(projectScope([`${directory}-other/a.ts`]).cedar_evidence, false, directory);
	}
	for (const path of [
		"src/authorizer.ts",
		"package.json",
		"tests/v4-principals.test.ts",
		"experiments/reproducer.ts",
		"verification/decision/run.ts",
		"verification/comparison/casbin/README.md",
	])
		assert.equal(projectScope([path]).cedar_evidence, false, path);
	assert.equal(projectScope([".github/ci/cedar-evidence.mjs"]).cedar_evidence, true);
	assert.equal(projectScope([]).cedar_evidence, false);
});

test("a core-only change with a non-sharded workspace runs both sets of checks", () => {
	for (const [path, folder, postgres] of [
		["packages/offline/src/index.ts", "packages/offline", false],
		["packages/query-postgres/src/index.ts", "packages/query-postgres", true],
	]) {
		const { scope, jobs, steps, postgresService } = planned(["scripts/release/io.ts", path]);
		assert.equal(scope.core, true, path);
		assert.equal(scope.g6, false, path);
		assert.equal(scope.g15, true, path);
		assert.ok(scope.selected.includes(folder), path);
		assert.ok(!scope.selected.includes("."), path);
		for (const lintPath of ["scripts/release", folder])
			assert.ok(scope.paths.split(" ").includes(lintPath), `${path}: lints ${lintPath}`);
		for (const step of [...rootCoreSteps, affectedLint, "Verify selected workspaces"])
			assert.ok(steps.has(step), `${path}: ${step}`);
		assert.equal(postgresService, postgres, path);
		for (const step of [
			"Set isolated PostgreSQL URLs",
			"Provision restricted PostgreSQL contract roles",
		])
			assert.equal(steps.has(step), postgres, `${path}: ${step}`);
		assert.equal(jobs["verify-consumers"], true, path);
		assert.equal(jobs.runtimes, true, path);
		assert.equal(jobs["verify-workspaces"], false, path);
		assert.equal(jobs["verify-workspaces-postgres"], false, path);

		const alone = planned([path]);
		assert.equal(alone.scope.core, false, path);
		assert.ok(alone.steps.has("Verify selected workspaces"), path);
		for (const step of rootCoreSteps) assert.ok(!alone.steps.has(step), `${path}: ${step}`);
	}
});

test("sharded selections keep the root core checks and leave workspaces to the shards", () => {
	for (const path of ["packages/sharing-postgres/src/index.ts", "src/authorizer.ts"]) {
		const { jobs, steps, postgresService } = planned([path]);
		for (const step of rootCoreSteps) assert.ok(steps.has(step), `${path}: ${step}`);
		assert.ok(!steps.has("Verify selected workspaces"), path);
		assert.equal(postgresService, false, path);
		assert.equal(jobs["verify-workspaces"], true, path);
		assert.equal(jobs["verify-workspaces-postgres"], true, path);
	}
});

/** Everything a plan checks, whichever job does it. */
function checksOf({ scope, jobs, steps, postgresService }, policy) {
	const shards = ["verify-workspaces-postgres", "verify-workspaces"];
	const postgres = new Set(policy.groups.postgres.components);
	const browserTests = {
		"packages/react": "Browser-test the @rolebook/react sharing demo",
		"examples/developer-lab": "Browser-test the developer lab",
	};
	// The shard jobs do this work too, so it is compared by workspace below.
	const shared = [
		"Set isolated PostgreSQL URLs",
		"Provision restricted PostgreSQL contract roles",
		"Verify selected workspaces",
		"Install Playwright Chromium for @rolebook/react",
		"Install Playwright Chromium for the developer lab",
		...Object.values(browserTests),
	];
	const checks = new Set();
	for (const [id, runs] of Object.entries(jobs))
		if (runs && !shards.includes(id)) checks.add(`job ${id}`);
	for (const step of steps) if (!shared.includes(step)) checks.add(`step ${step}`);
	for (const folder of policy.workspaces) {
		if (folder === ".") continue;
		// The shard presets take every workspace, not only the selected ones.
		const sharded = jobs[postgres.has(folder) ? shards[0] : shards[1]];
		const direct = steps.has("Verify selected workspaces") && scope.selected.includes(folder);
		if (sharded || direct) checks.add(`verify ${folder}`);
		if (postgres.has(folder) && (sharded || (direct && postgresService)))
			checks.add(`verify ${folder} on PostgreSQL`);
		if (browserTests[folder] && (sharded || steps.has(browserTests[folder])))
			checks.add(`browser ${folder}`);
	}
	return checks;
}

test("sending Better Auth to the shards drops no check that one job ran before", () => {
	const policy = projectPolicy();
	const before = projectPolicy();
	before.groups.g6.components = before.groups.g6.components.filter(
		(folder) => folder !== "packages/better-auth",
	);
	assert.notDeepEqual(before, policy);
	const folders = Object.keys(policy.components);
	const inputs = [
		...folders.map((folder) => (folder === "." ? "src/a.ts" : `${folder}/src/a.ts`)),
		...folders.map((folder) => (folder === "." ? "package.json" : `${folder}/package.json`)),
		...Object.keys(policy.inputs),
		...policy.coreOnly.flatMap((path) => [path, `${path}/a.ts`]),
		...policy.coreOnlyExclude,
		...policy.governance,
		".changeset/a.md",
		".github/workflows/ci.yml",
		"AGENTS.md",
		"docs/MAINTAINING.md",
		"internal/package.json",
		"patches/a.patch",
		"unknown.config.ts",
	];
	const moved = new Set();
	const compare = (paths) => {
		const label = paths?.join(" ") ?? "full run";
		const [old, now] = [planned(paths, before), planned(paths, policy)];
		// Only the job that runs the workspaces may change.
		assert.deepEqual({ ...now.scope, g6: old.scope.g6 }, old.scope, label);
		const checks = checksOf(now, policy);
		for (const check of checksOf(old, before)) assert.ok(checks.has(check), `${label}: ${check}`);
		const betterAuth = now.scope.selected.includes("packages/better-auth");
		if (betterAuth) {
			assert.equal(now.scope.g6, true, `${label}: Better Auth runs in the shards`);
			assert.ok(!now.steps.has("Verify selected workspaces"), label);
			assert.equal(now.postgresService, false, label);
		} else assert.equal(now.scope.g6, old.scope.g6, label);
		return now.scope.g6 !== old.scope.g6;
	};
	compare(null);
	compare([]);
	for (const path of inputs) {
		if (compare([path])) moved.add(path.split("/").slice(0, 2).join("/"));
		// Another change beside it must not lose checks either.
		for (const other of ["packages/better-auth/src/a.ts", "tests/v4-a.test.ts"])
			compare([path, other]);
	}
	assert.deepEqual([...moved].sort(), [
		"packages/better-auth",
		"packages/react",
		"packages/sharing-better-auth",
		"packages/teams",
	]);
});

test("a Better Auth change runs the shards without the root core checks", () => {
	for (const folder of ["better-auth", "react", "sharing-better-auth", "teams"]) {
		const { scope, jobs, steps } = planned([`packages/${folder}/src/index.ts`]);
		assert.equal(scope.full, false, folder);
		assert.equal(scope.core, false, folder);
		for (const id of ["verify-core", "verify-consumers", "runtimes"])
			assert.equal(jobs[id], true, `${folder}: ${id}`);
		assert.equal(jobs["verify-workspaces-postgres"], true, folder);
		assert.equal(jobs["verify-workspaces"], true, folder);
		assert.ok(steps.has(affectedLint), folder);
		for (const step of [...rootCoreSteps, "Verify selected workspaces"])
			assert.ok(!steps.has(step), `${folder}: ${step}`);
	}
});

test("every workspace selects packed exports and installed runtimes", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url)));
	for (const folder of policy.workspaces) {
		const path = folder === "." ? "src/index.ts" : `${folder}/src/__scope_probe__.ts`;
		const { jobs } = planned([path]);
		assert.equal(jobs["verify-core"], true, folder);
		assert.equal(jobs["verify-consumers"], true, folder);
		assert.equal(jobs.runtimes, true, folder);
	}
});

test("SDK caches are pinned, keyed on toolchain and lockfiles, and cannot replay test results", () => {
	const go = workflowJob("sdk-go");
	const rust = workflowJob("sdk-rust");
	for (const job of [go, rust]) {
		assert.match(job, /uses: actions\/cache@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/);
		assert.match(job, /\n {8}key: sdk-\w+-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-/);
	}
	assert.match(go, /steps\.go\.outputs\.go-version \}\}-\$\{\{ hashFiles\('sdks\/go\/go\.\*'/);
	assert.match(
		rust,
		/steps\.rust\.outputs\.cachekey \}\}-\$\{\{ hashFiles\('sdks\/rust\/Cargo\.lock'/,
	);
	// Go would replay a cached pass, because these tests read fixtures outside their module.
	const tests = go.split("\n").filter((line) => /^\s+go .*\btest\b/.test(line));
	assert.ok(tests.length > 0);
	for (const line of tests) assert.match(line, / -count=1 /);
	// Cargo would skip recompiling a cached first-party crate if mtimes look older.
	const clean = rust.indexOf(
		"cargo clean --locked --manifest-path sdks/rust/Cargo.toml -p rolebook",
	);
	assert.ok(clean > rust.indexOf("actions/cache@"));
	assert.ok(clean < rust.indexOf("cargo clippy"));
	assert.match(
		rust,
		/cargo clean --locked --manifest-path examples\/http\/rust\/Cargo\.toml -p rolebook -p rolebook-axum-example/,
	);
	assert.ok(!rust.includes("xargs -0 touch"));
	assert.ok(
		rust.indexOf('rm -rf "$CARGO_TARGET_DIR/doc" "$CARGO_TARGET_DIR/package"') >
			rust.indexOf("cargo package"),
	);
});
