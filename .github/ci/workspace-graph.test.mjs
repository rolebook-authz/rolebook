import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { select } from "./affected.mjs";
import {
	apartPattern,
	compareTrees,
	parseShardSpec,
	planTasks,
	runBuilds,
	shardPackages,
	testParts,
	workspaceTestWeight,
} from "./workspace-graph.mjs";

const root = {
	name: "@rolebook/core",
	directory: ".",
	scripts: { build: "build", verify: "verify" },
};
const sharing = {
	name: "@rolebook/sharing",
	directory: "packages/sharing",
	peerDependencies: { "@rolebook/core": "workspace:*" },
	scripts: { build: "build", verify: "verify" },
};
const sqlite = {
	name: "@rolebook/sharing-sqlite",
	directory: "packages/sharing-sqlite",
	peerDependencies: { "@rolebook/sharing": "workspace:*", "@rolebook/core": "workspace:*" },
	devDependencies: { "@rolebook/teams": "workspace:*" },
	scripts: { build: "build", verify: "verify" },
};
const teams = {
	name: "@rolebook/teams",
	directory: "packages/teams",
	peerDependencies: { "@rolebook/sharing": "workspace:*" },
	scripts: { build: "build", verify: "verify" },
};
const skills = {
	name: "@rolebook/skills-bundle",
	directory: "skills",
	devDependencies: { "@rolebook/core": "workspace:*", "@rolebook/sharing": "workspace:*" },
	scripts: { build: "build", verify: "verify" },
};

test("root freshness sits between the root build and a dependent build", () => {
	const plan = planTasks([root, sharing], ["@rolebook/sharing"]);
	const ids = plan.tasks.map((task) => task.id);
	assert.ok(ids.indexOf("@rolebook/core:build") < ids.indexOf("@rolebook/core:fresh"));
	assert.ok(ids.indexOf("@rolebook/core:fresh") < ids.indexOf("@rolebook/sharing:build"));
	assert.ok(!ids.includes("@rolebook/core:verify"));
});

test("verify waits for dev-only test dependencies without making them production build edges", () => {
	const plan = planTasks([root, sharing, sqlite, teams], ["@rolebook/sharing-sqlite"]);
	const sqliteBuild = plan.tasks.find((task) => task.id === "@rolebook/sharing-sqlite:build");
	const sqliteVerify = plan.tasks.find((task) => task.id === "@rolebook/sharing-sqlite:verify");
	assert.ok(!sqliteBuild.dependsOn.includes("@rolebook/teams:build"));
	assert.ok(sqliteVerify.dependsOn.includes("@rolebook/teams:build"));
	assert.ok(!plan.tasks.some((task) => task.id === "@rolebook/teams:verify"));
});

test("exampleBuilds schedules the recipe dependency only for verification", () => {
	const policy = { exampleBuilds: { [sharing.name]: [sqlite.name] } };
	const plan = planTasks([root, sharing, sqlite, teams], [sharing.name], policy);
	const dependencies = (task) =>
		plan.tasks.find((t) => t.id === `${sharing.name}:${task}`).dependsOn;
	assert.ok(dependencies("verify").includes(`${sqlite.name}:build`));
	assert.ok(!dependencies("build").includes(`${sqlite.name}:build`));
	assert.ok(!plan.tasks.some((t) => t.id === `${sqlite.name}:verify`));
});

test("a build-only plan orders production dependencies and adds no verify or dev builds", () => {
	const noVerify = { ...sqlite, scripts: { build: "build" } };
	const plan = planTasks(
		[root, sharing, noVerify, teams],
		["@rolebook/sharing-sqlite"],
		{},
		{
			buildOnly: true,
		},
	);
	const ids = plan.tasks.map((task) => task.id);
	assert.deepEqual(
		ids.filter((id) => id.endsWith(":build")),
		["@rolebook/core:build", "@rolebook/sharing:build", "@rolebook/sharing-sqlite:build"],
	);
	assert.ok(!ids.some((id) => id.endsWith(":verify")));
	assert.ok(!ids.includes("@rolebook/teams:build"));
	assert.throws(
		() => planTasks([root, sharing, noVerify], ["@rolebook/sharing-sqlite"]),
		/no verify/,
	);
});

test("skills build includes its declared workspace devDependencies", () => {
	const plan = planTasks([root, sharing, skills], ["@rolebook/skills-bundle"], {
		devBuild: ["@rolebook/skills-bundle"],
	});
	const build = plan.tasks.find((task) => task.id === "@rolebook/skills-bundle:build");
	assert.ok(build.dependsOn.includes("@rolebook/sharing:build"));
	assert.ok(build.dependsOn.includes("@rolebook/core:fresh"));
});

test("a build discovered through a dependency still waits for its own dependencies", () => {
	const sharing = {
		name: "sharing",
		directory: "packages/sharing",
		scripts: { build: "build", verify: "verify" },
	};
	const http = {
		name: "http",
		directory: "packages/http",
		dependencies: { sharing: "workspace:*" },
		scripts: { build: "build", verify: "verify" },
	};
	const kit = {
		name: "kit",
		directory: "packages/kit",
		dependencies: { http: "workspace:*" },
		scripts: { build: "build", verify: "verify" },
	};
	const plan = planTasks([sharing, http, kit], ["kit"]);
	const httpBuild = plan.tasks.find((task) => task.id === "http:build");
	assert.ok(httpBuild.dependsOn.includes("sharing:build"));
	const ids = plan.tasks.map((task) => task.id);
	assert.ok(ids.indexOf("sharing:build") < ids.indexOf("http:build"));
	assert.ok(ids.indexOf("http:build") < ids.indexOf("kit:build"));
});

test("a dependency cycle names the edge", () => {
	const left = {
		name: "left",
		directory: "packages/left",
		dependencies: { right: "workspace:*" },
		scripts: { build: "build", verify: "verify" },
	};
	const right = {
		name: "right",
		directory: "packages/right",
		dependencies: { left: "workspace:*" },
		scripts: { build: "build", verify: "verify" },
	};
	assert.throws(() => planTasks([left, right], ["left"]), /Workspace task cycle/);
});

test("unknown packages and duplicate names fail before execution", () => {
	assert.throws(() => planTasks([root], ["missing"]), /Unknown package/);
	assert.throws(
		() =>
			planTasks(
				[root, { ...sharing, name: "@rolebook/core", directory: "packages/other" }],
				["@rolebook/core"],
			),
		/Duplicate workspace name/,
	);
});

const nextStarter = "examples/nextjs-app-router";
test("representative selections still include the package that changed", () => {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url), "utf8"));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components)) {
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	}
	const expectSelected = {
		"src/index.ts": ".",
		"packages/sharing-sqlite/src/index.ts": "packages/sharing-sqlite",
		"packages/teams/src/index.ts": "packages/teams",
		"skills/src/rolebook-setup/SKILL.md": "skills",
		"examples/sharing-hono-sqlite/src/app.ts": "examples/sharing-hono-sqlite",
		"examples/delegated-agent-sqlite/src/demo.ts": "examples/delegated-agent-sqlite",
		"examples/delegated-agent-sqlite/tests/demo.test.ts": "examples/delegated-agent-sqlite",
		"examples/tanstack-start/src/router.tsx": "examples/tanstack-start",
		"examples/nextjs-app-router/app/page.tsx": "examples/nextjs-app-router",
		"examples/ai-agent/src/agent.ts": "examples/ai-agent",
		"examples/developer-lab/src/app.ts": "examples/developer-lab",
		// The reference app builds against these, so a change to any of them reruns its smoke test.
		"packages/better-auth/src/plugin.ts": "examples/sharing-hono-sqlite",
		"packages/server/src/hono.ts": "examples/sharing-hono-sqlite",
		"packages/sharing-sqlite/src/protected-authority.ts": "examples/delegated-agent-sqlite",
		"packages/server/src/tanstack-start.ts": "examples/tanstack-start",
		"packages/react/src/react/context.tsx": "examples/tanstack-start",
		// The agent starter runs the engine, its Vercel AI SDK adapter and the approval queue.
		"packages/ai/src/engine.ts": "examples/ai-agent",
		"packages/vercel-ai-sdk/src/index.ts": "examples/ai-agent",
		"packages/guardrails/src/approvals.ts": "examples/ai-agent",
	};
	for (const [path, folder] of Object.entries(expectSelected)) {
		const scope = select([path], policy, manifests);
		assert.ok(scope.selected.includes(folder), `${path} must select ${folder}`);
	}
	for (const path of [
		"examples/delegated-agent-sqlite/src/demo.ts",
		"examples/delegated-agent-sqlite/tests/demo.test.ts",
	]) {
		const scope = select([path], policy, manifests);
		assert.deepEqual(scope.selected, ["examples/delegated-agent-sqlite"]);
		assert.equal(scope.full, false);
		assert.equal(scope.g0, true);
		assert.equal(scope.g15, true);
	}
	// The guide's snippets are checked against the TanStack packages this example installs.
	const start = select(["examples/tanstack-start/src/router.tsx"], policy, manifests);
	assert.deepEqual([...start.selected].sort(), ["examples/tanstack-start", "scripts/docs"]);
	assert.equal(start.full, false);
	assert.equal(start.g0, true);
	assert.equal(start.g15, true);
	// It needs Core alone, so a Core change selects it and a Sharing change does not.
	assert.ok(select(["src/index.ts"], policy, manifests).selected.includes(nextStarter));
	const sharing = select(["packages/sharing/src/index.ts"], policy, manifests);
	assert.equal(sharing.selected.includes(nextStarter), false);
	const next = select([`${nextStarter}/app/page.tsx`], policy, manifests);
	assert.deepEqual(next.selected, [nextStarter]);
	assert.equal(next.full, false);
	assert.equal(next.g0, true);
	assert.equal(next.g15, true);
	// It has no database, so its own change starts no other workspace.
	const agent = select(["examples/ai-agent/src/agent.ts"], policy, manifests);
	assert.deepEqual(agent.selected, ["examples/ai-agent"]);
	assert.equal(agent.full, false);
	assert.equal(agent.g0, true);
	assert.equal(agent.g15, true);
	assert.equal(agent.postgres, false);
	const docs = select(["docs/SECURITY_MODEL.md"], policy, manifests);
	assert.ok(docs.selected.includes("scripts/docs"));
	assert.ok(!docs.selected.includes("packages/sharing-sqlite"));
});

test("replacement of a hardlinked file is stale even when an in-place edit would not be", () => {
	const directory = mkdtempSync(join(tmpdir(), "root-fresh-"));
	try {
		const source = join(directory, "dist");
		const installed = join(directory, "installed");
		mkdirSync(source);
		mkdirSync(installed);
		const live = join(source, "index.js");
		writeFileSync(live, "one");
		linkSync(live, join(installed, "index.js"));
		writeFileSync(live, "one-edited-in-place");
		const inPlace = compareTrees(
			new Map([["index.js", readFileSync(live).toString()]]),
			new Map([["index.js", readFileSync(join(installed, "index.js")).toString()]]),
		);
		assert.deepEqual(inPlace, []);
		rmSync(live);
		writeFileSync(live, "replaced");
		const replaced = compareTrees(
			new Map([["index.js", readFileSync(live).toString()]]),
			new Map([["index.js", readFileSync(join(installed, "index.js")).toString()]]),
		);
		assert.deepEqual(replaced, ["index.js"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("parseShardSpec accepts 1-based <index>/<total> and rejects malformed or out-of-range values", () => {
	assert.deepEqual(parseShardSpec("1/3"), { index: 1, total: 3 });
	assert.deepEqual(parseShardSpec("3/3"), { index: 3, total: 3 });
	for (const bad of ["0/3", "4/3", "1/0", "-1/3", "1/", "/3", "abc", "1/3 extra"]) {
		assert.throws(() => parseShardSpec(bad), /Invalid --shard/, bad);
	}
});

test("shardPackages balances heavy suites across disjoint shards covering every item", () => {
	const items = [
		{ name: "alpha", weight: 99 },
		{ name: "beta", weight: 81 },
		{ name: "gamma", weight: 36 },
		{ name: "delta", weight: 15 },
		{ name: "epsilon", weight: 10 },
	];
	const shards = [1, 2, 3].map((index) => shardPackages(items, index, 3));
	assert.deepEqual(shards.flat().sort(), items.map((item) => item.name).sort());
	assert.equal(new Set(shards.flat()).size, items.length);
	const alphaShard = shards.findIndex((shard) => shard.includes("alpha"));
	const betaShard = shards.findIndex((shard) => shard.includes("beta"));
	assert.notEqual(alphaShard, betaShard);
});

test("testParts puts every separate file in exactly one part", () => {
	const table = {
		big: {
			seconds: 10,
			apart: [
				{ files: ["tests/a.test.ts"], seconds: 8 },
				{ files: ["tests/b.test.ts", "tests/c.test.tsx"], seconds: 5 },
			],
		},
		small: { seconds: 3 },
	};
	const parts = testParts(table);
	assert.deepEqual(
		parts.map(({ id, files, weight }) => [id, files, weight]),
		[
			["big:tests-1", ["tests/a.test.ts"], 8],
			["big:tests-2", ["tests/b.test.ts", "tests/c.test.tsx"], 5],
		],
	);
	assert.equal(
		apartPattern(table, "big"),
		"{tests/a.test.ts,tests/b.test.ts,tests/c.test.tsx}",
		"the coverage run leaves out exactly the files of the parts",
	);
	assert.equal(apartPattern(table, "small"), "");
	assert.equal(apartPattern(table, "unknown"), "");
	assert.equal(
		apartPattern({ one: { apart: [{ files: ["tests/a.test.ts"] }] } }, "one"),
		"tests/a.test.ts",
	);
	const refuse = (apart, message) => assert.throws(() => testParts({ big: { apart } }), message);
	refuse([{ files: [], seconds: 1 }], /without files/);
	refuse([{ seconds: 1 }], /without files/);
	for (const file of ["tests/*.test.ts", "tests/{a,b}.test.ts", "tests", "tests/helper.ts"])
		refuse([{ files: [file], seconds: 1 }], /not a plain test file path/);
	refuse(
		[
			{ files: ["tests/a.test.ts"], seconds: 1 },
			{ files: ["tests/a.test.ts"], seconds: 1 },
		],
		/in two test parts/,
	);
	for (const seconds of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1"])
		refuse([{ files: ["tests/a.test.ts"], seconds }], /seconds must be a positive finite number/);
	const owner = { files: ["tests/a.test.ts"], seconds: 1, owns: ["src/a.ts"] };
	refuse([{ ...owner, owns: ["src/*.ts"] }], /not a plain source path/);
	refuse([owner, { ...owner, files: ["tests/b.test.ts"] }], /two test parts that own src\/a\.ts/);
	const shared = { ...owner, coverageTests: ["tests/shared.test.ts"] };
	const withCoverage = { big: { apart: [shared] } };
	assert.deepEqual(testParts(withCoverage)[0].files, ["tests/a.test.ts", "tests/shared.test.ts"]);
	assert.equal(apartPattern(withCoverage, "big"), "tests/a.test.ts");
	refuse([{ ...shared, owns: [] }], /owns no source file/);
	refuse([shared, { files: shared.coverageTests, seconds: 1 }], /outside the package coverage run/);
	for (const file of ["tests/*.test.ts", "tests/../other.test.ts", "tests/sources-loaded.test.ts"])
		refuse([{ ...owner, coverageTests: [file] }], /invalid coverage test/);
	refuse(
		[{ ...owner, coverageTests: [...shared.coverageTests, ...shared.coverageTests] }],
		/distinct coverage tests/,
	);
});

test("testParts accepts one spelling of each path and no unknown keys", () => {
	const valid = {
		files: ["tests/a.test.ts", "tests/sub/b.test.tsx"],
		seconds: 1,
		owns: ["src/a.ts", "src/sub/b.tsx"],
		coverageTests: ["tests/c.test.ts", "tests/sub/d.test.ts"],
	};
	const workspace = { seconds: 1, testArgs: ["--timeout", "30000"], parallel: true };
	assert.equal(testParts({ big: { ...workspace, apart: [valid] } }).length, 1);

	const paths = {
		files: ["tests", "a.test.ts", /not a plain test file path/],
		owns: ["src", "a.ts", /not a plain source path/],
		coverageTests: ["tests", "a.test.ts", /invalid coverage test/],
	};
	for (const [field, [dir, file, message]] of Object.entries(paths)) {
		for (const path of [
			`${dir}/../${dir}/${file}`,
			`${dir}/sub/../${file}`,
			`../${dir}/${file}`,
			`./${dir}/${file}`,
			`${dir}/./${file}`,
			`/${dir}/${file}`,
			`${dir}//${file}`,
			`${dir}/${file}/`,
			`${dir}/*/${file}`,
			`${dir}/*${file}`,
			[`${dir}/${file}`],
			1,
			null,
		])
			assert.throws(
				() => testParts({ big: { apart: [{ ...valid, [field]: [path] }] } }),
				message,
				`${field} must reject ${JSON.stringify(path)}`,
			);
		assert.throws(() => testParts({ big: { apart: [{ ...valid, [field]: `${dir}/${file}` }] } }));
	}

	for (const key of ["withRest", "coverageTest"]) {
		for (const value of [true, valid.coverageTests, undefined])
			assert.throws(
				() => testParts({ big: { apart: [{ ...valid, [key]: value }] } }),
				new RegExp(`big test part 1 has unknown keys: ${key}`),
			);
		assert.throws(
			() => testParts({ big: { [key]: true, apart: [valid] } }),
			new RegExp(`big has unknown keys: ${key}`),
		);
	}
});

function workflowJob(workflowText, jobId) {
	const jobBlockPattern = new RegExp(
		`^  ${jobId}:\\n([\\s\\S]*?)(?=^  [a-z0-9-]+:|(?![\\s\\S]))`,
		"m",
	);
	const block = workflowText.match(jobBlockPattern)?.[1];
	assert.ok(block, `workflow must define job ${jobId}`);
	return block;
}

function parseWorkflowShardMatrix(workflowText, jobId) {
	const block = workflowJob(workflowText, jobId);
	const matrixMatch = block.match(/^\s*shard:\s*\[([^\]]+)\]/m);
	assert.ok(matrixMatch, `${jobId} must declare strategy.matrix.shard`);
	const shards = matrixMatch[1]
		.split(",")
		.map((item) => Number(item.trim()))
		.filter((item) => Number.isInteger(item));
	assert.deepEqual(
		shards,
		Array.from({ length: shards.length }, (_, i) => i + 1),
		`${jobId} matrix shards must be contiguous 1..N`,
	);
	assert.match(
		block,
		/JOB_INDEX:\s*\$\{\{\s*strategy\.job-index\s*\}\}/,
		`${jobId} must derive shard index from strategy.job-index`,
	);
	assert.match(
		block,
		/JOB_TOTAL:\s*\$\{\{\s*strategy\.job-total\s*\}\}/,
		`${jobId} must derive shard total from strategy.job-total`,
	);
	assert.match(
		block,
		/--shard "\$\(\(JOB_INDEX \+ 1\)\)\/\$\{JOB_TOTAL\}"/,
		`${jobId} must pass derived shard index/total to workspaces CLI`,
	);
	return shards;
}

function discoverRootWorkspaces(repoRoot) {
	const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
	const dirs = [];
	for (const pattern of manifest.workspaces ?? []) {
		if (pattern.endsWith("/*")) {
			const parent = pattern.slice(0, -2);
			for (const entry of readdirSync(join(repoRoot, parent), { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const dir = `${parent}/${entry.name}`;
				if (readdirSync(join(repoRoot, dir)).includes("package.json")) dirs.push(dir);
			}
		} else {
			dirs.push(pattern);
		}
	}
	return dirs.sort();
}

function extractVerifyAggregatorScript(workflowText) {
	const match = workflowText.match(
		/^ {2}verify:\n[\s\S]*?- name: Verify package results\n[\s\S]*?run: \|\n((?:        .*\n?)+)/m,
	);
	assert.ok(match, "ci.yml must contain Verify package results run script");
	return match[1].replace(/^ {8}/gm, "");
}

test("committed CI workflow shards partition every discovered non-root workspace disjointly and keep heavy suites apart", () => {
	const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
	const workflowText = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
	const pgMatrix = parseWorkflowShardMatrix(workflowText, "verify-workspaces-postgres");
	const nonPgMatrix = parseWorkflowShardMatrix(workflowText, "verify-workspaces");

	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url), "utf8"));
	const postgresDirs = new Set(policy.groups.postgres.components);
	assert.ok(
		!postgresDirs.has("packages/react"),
		"packages/react must stay in non-PostgreSQL shards so its Playwright E2E job runs",
	);

	const discoveredDirs = discoverRootWorkspaces(repoRoot);
	assert.deepEqual(
		discoveredDirs,
		policy.workspaces.filter((dir) => dir !== ".").sort(),
		"affected.json workspaces must match root package.json workspaces",
	);

	const table = JSON.parse(readFileSync(new URL("./test-parts.json", import.meta.url), "utf8"));
	const parts = testParts(table);
	const packages = discoveredDirs.map((dir) => {
		const { name, scripts } = JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8"));
		return { name, dir, scripts };
	});
	// The journey directory holds tests too, and the shared pattern below only requires `tests`.
	const betterAuth = packages.find(({ name }) => name === "@rolebook/better-auth");
	assert.ok(existsSync(join(repoRoot, betterAuth.dir, "journey/signup-share.test.ts")));
	assert.match(
		betterAuth.scripts["test:coverage"],
		/(?:^|&& )bun test tests journey --coverage(?: |$)/,
		"@rolebook/better-auth must run both tests and journey with coverage",
	);
	for (const [name, config] of Object.entries(table)) {
		const pkg = packages.find((item) => item.name === name);
		assert.ok(pkg, `test-parts.json names ${name}, which is not a workspace`);
		assert.ok(config.seconds > 0, `${name} needs its measured seconds`);
		if (!config.apart) continue;
		// The package's own coverage run is the only place that leaves these files out.
		assert.match(
			pkg.scripts["test:coverage"],
			/bun test tests[^&]* --coverage[^&]* \$\{ROLEBOOK_TESTS_APART:\+--path-ignore-patterns=\$ROLEBOOK_TESTS_APART\}/,
			`${name} must leave its separate test files out of the coverage run only`,
		);
		// Without this file, a source file that only the separate tests load would leave the report.
		const loader = "tests/sources-loaded.test.ts";
		assert.ok(existsSync(join(repoRoot, pkg.dir, loader)), `${name} needs ${loader}`);
		assert.ok(
			config.apart.every(({ files }) => !files.includes(loader)),
			`${name} must run ${loader} with coverage`,
		);
		if (config.apart.some(({ owns = [] }) => owns.length > 0)) {
			assert.match(
				pkg.scripts["test:coverage"],
				/ \$\{ROLEBOOK_COVERAGE_CONFIG:\+--config="\$ROLEBOOK_COVERAGE_CONFIG"\}/,
				`${name} must leave the sources its test parts own out of its coverage report`,
			);
			// Bun 1.4.3 does not apply another config's ignore patterns with parallel workers.
			assert.ok(!config.parallel, `${name} cannot own sources in parts and run parallel workers`);
		}
		const sources = new Set(
			readdirSync(join(repoRoot, pkg.dir, "src"), { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
				.map((entry) =>
					relative(join(repoRoot, pkg.dir), join(entry.parentPath, entry.name)).replaceAll(
						"\\",
						"/",
					),
				),
		);
		for (const { files, seconds, owns = [], coverageTests = [] } of config.apart) {
			assert.ok(seconds > 0, `${name} test parts need their measured seconds`);
			for (const file of owns) assert.ok(sources.has(file), `${name} has no source file ${file}`);
			for (const file of [...files, ...coverageTests])
				assert.ok(existsSync(join(repoRoot, pkg.dir, file)), `${name} has no ${file}`);
		}
	}
	const records = packages.flatMap(({ name, dir }) => [
		{ name, dir, weight: workspaceTestWeight(repoRoot, dir, table[name]?.seconds) },
		...parts
			.filter((part) => part.package === name)
			.map(({ id, weight }) => ({ name: id, dir, weight })),
	]);
	const pgItems = records.filter((item) => postgresDirs.has(item.dir));
	const nonPgItems = records.filter((item) => !postgresDirs.has(item.dir));
	const pgShards = pgMatrix.map((index) => shardPackages(pgItems, index, pgMatrix.length));
	const nonPgShards = nonPgMatrix.map((index) =>
		shardPackages(nonPgItems, index, nonPgMatrix.length),
	);
	const allAssigned = [...pgShards, ...nonPgShards].flat();
	assert.equal(new Set(allAssigned).size, allAssigned.length, "no workspace is verified twice");
	assert.deepEqual(
		allAssigned.sort(),
		records.map((item) => item.name).sort(),
		"every non-root workspace and test part belongs to a committed workflow shard",
	);
	const sharingShard = nonPgShards.findIndex((shard) => shard.includes("@rolebook/sharing"));
	const sqliteShard = nonPgShards.findIndex((shard) => shard.includes("@rolebook/sharing-sqlite"));
	assert.notEqual(sharingShard, sqliteShard, "sharing and sharing-sqlite run in parallel shards");
	assert.ok(
		policy.groups.g6.components.includes("packages/better-auth"),
		"Better Auth must run in the shards: one job cannot hold it within the verify-core timeout",
	);
});

test("committed Verify package aggregator script fails closed on missing, inconsistent, or failed inputs", () => {
	const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
	const workflowText = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
	const script = extractVerifyAggregatorScript(workflowText);
	// The experiment jobs are consistent unless a case overrides one, so each case fails for its own reason.
	const runScript = (env) =>
		spawnSync("sh", ["-c", script], {
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				// A case that does not name core gets the value of g6. They differ for a Better Auth or
				// a core-only selection, so those cases name both.
				CORE: env.G6,
				G1: "false",
				DOCS: "false",
				POSTGRES: "false",
				SDK_PYTHON: "false",
				SDK_GO: "false",
				SDK_RUST: "false",
				EXPERIMENT_184: env.FULL === "true" ? "true" : "false",
				EXPERIMENT_RESULT: env.FULL === "true" ? "success" : "skipped",
				EXPERIMENT_206: env.FULL === "true" ? "true" : "false",
				EXPERIMENT_206_RESULT: env.FULL === "true" ? "success" : "skipped",
				EXPERIMENT_230: env.FULL === "true" ? "true" : "false",
				EXPERIMENT_230_RESULT: env.FULL === "true" ? "success" : "skipped",
				EXPERIMENT_WORKFLOW: env.FULL === "true" ? "true" : "false",
				EXPERIMENT_WORKFLOW_RESULT: env.FULL === "true" ? "success" : "skipped",
				...env,
			},
			encoding: "utf8",
		});

	const coreOnlyRun = {
		AFFECTED_RESULT: "success",
		FULL: "false",
		CORE: "true",
		G6: "false",
		G15: "false",
		CORE_RESULT: "success",
		CONSUMERS_RESULT: "skipped",
		POSTGRES_RESULT: "skipped",
		WORKSPACES_RESULT: "skipped",
		DECISION_SERVICE: "false",
		CONTAINER_RESULT: "skipped",
	};
	const mixedRun = { ...coreOnlyRun, G15: "true", CONSUMERS_RESULT: "success" };
	// Better Auth uses the workspace shards without the root core checks.
	const betterAuthRun = {
		...mixedRun,
		CORE: "false",
		G6: "true",
		SELECTED: '["packages/better-auth","packages/cli"]',
		POSTGRES_RESULT: "success",
		WORKSPACES_RESULT: "success",
	};
	const fullRun = {
		AFFECTED_RESULT: "success",
		FULL: "true",
		G6: "true",
		G15: "true",
		CORE_RESULT: "success",
		CONSUMERS_RESULT: "success",
		POSTGRES_RESULT: "success",
		WORKSPACES_RESULT: "success",
		DECISION_SERVICE: "true",
		CONTAINER_RESULT: "success",
	};

	// Legitimate passing cases: full run, non-root package run, core-only run, docs-only skip
	for (const [label, env] of [
		["core-only run", coreOnlyRun],
		["core and package run", mixedRun],
		["Better Auth run in the shards", betterAuthRun],
		["full run", fullRun],
		[
			"non-root package run",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"package run without the decision service",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"docs-only skip",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "false",
				CORE_RESULT: "skipped",
				CONSUMERS_RESULT: "skipped",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "skipped",
			},
		],
	]) {
		const res = runScript(env);
		assert.equal(res.status, 0, `${label} must pass (stderr: ${res.stderr})`);
	}

	// Fail-closed rejection cases: missing outputs, inconsistent implications, failures/cancellations/unexpected skips
	for (const [label, env] of [
		["core-only run whose core checks were skipped", { ...coreOnlyRun, CORE_RESULT: "skipped" }],
		["core-only run whose core checks failed", { ...coreOnlyRun, CORE_RESULT: "failure" }],
		["core-only run that ran consumers", { ...coreOnlyRun, CONSUMERS_RESULT: "success" }],
		["core-only run that ran PostgreSQL shards", { ...coreOnlyRun, POSTGRES_RESULT: "success" }],
		["core-only run that ran workspace shards", { ...coreOnlyRun, WORKSPACES_RESULT: "success" }],
		["core-only run that ran the container", { ...coreOnlyRun, CONTAINER_RESULT: "success" }],
		["core and package run without consumers", { ...mixedRun, CONSUMERS_RESULT: "skipped" }],
		["core ran although nothing selected it", { ...coreOnlyRun, CORE: "false" }],
		[
			"g6 without core or Better Auth",
			{ ...betterAuthRun, SELECTED: '["packages/sharing-better-auth"]' },
		],
		["g6 without core or a selection", { ...betterAuthRun, SELECTED: "" }],
		["full run without core", { ...fullRun, CORE: "false" }],
		[
			"full run without core that selects only Better Auth",
			{ ...fullRun, CORE: "false", SELECTED: betterAuthRun.SELECTED },
		],
		[
			"g6 without core for the root package",
			{ ...betterAuthRun, SELECTED: '[".","packages/better-auth"]' },
		],
		[
			"g6 without core for Sharing PostgreSQL",
			{ ...betterAuthRun, SELECTED: '["packages/better-auth","packages/sharing-postgres"]' },
		],
		...[
			'["packages/better-auth"',
			'["packages/better-auth",]',
			'["packages/better-auth"] trailing',
			'["packages/better-auth"]["packages/better-auth"]',
			'"packages/better-auth"',
			'{"selected":["packages/better-auth"]}',
			'[["packages/better-auth"]]',
			'["packages/better-auth",1]',
		].map((SELECTED) => [
			`g6 without core and the malformed selection ${SELECTED}`,
			{ ...betterAuthRun, SELECTED },
		]),
		[
			"Better Auth run without g15",
			{ ...betterAuthRun, G15: "false", CONSUMERS_RESULT: "skipped" },
		],
		...["skipped", "failure", "cancelled"].flatMap((result) => [
			[
				`Better Auth run, PostgreSQL shards ${result}`,
				{ ...betterAuthRun, POSTGRES_RESULT: result },
			],
			[
				`Better Auth run, workspace shards ${result}`,
				{ ...betterAuthRun, WORKSPACES_RESULT: result },
			],
			[`Better Auth run, core job ${result}`, { ...betterAuthRun, CORE_RESULT: result }],
		]),
		...["CORE", "G1", "G6", "DOCS", "POSTGRES", "SDK_PYTHON", "SDK_GO", "SDK_RUST"].flatMap(
			(flag) => [
				[`missing ${flag} output`, { ...mixedRun, [flag]: "" }],
				[`malformed ${flag} output`, { ...mixedRun, [flag]: "True" }],
			],
		),
		[
			"missing G15 output",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "",
				CORE_RESULT: "skipped",
				CONSUMERS_RESULT: "skipped",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"missing FULL output",
			{
				AFFECTED_RESULT: "success",
				FULL: "",
				G6: "true",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "success",
				WORKSPACES_RESULT: "success",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"inconsistent g6=true with g15=false",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "true",
				G15: "false",
				CORE_RESULT: "skipped",
				CONSUMERS_RESULT: "skipped",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"inconsistent full=true with g6=false",
			{
				AFFECTED_RESULT: "success",
				FULL: "true",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"failed postgres shard",
			{
				AFFECTED_RESULT: "success",
				FULL: "true",
				G6: "true",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "failure",
				WORKSPACES_RESULT: "success",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"cancelled workspace shard",
			{
				AFFECTED_RESULT: "success",
				FULL: "true",
				G6: "true",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "success",
				WORKSPACES_RESULT: "cancelled",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"unexpected skip on required core check",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "skipped",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"failed package consumers check",
			{
				AFFECTED_RESULT: "success",
				FULL: "true",
				G6: "true",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "failure",
				POSTGRES_RESULT: "success",
				WORKSPACES_RESULT: "success",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"unexpected skip on required package consumers check",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "skipped",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"package consumers ran although g15 was not selected",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "false",
				CORE_RESULT: "skipped",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"missing decision_service output",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"failed decision-service container check",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "failure",
			},
		],
		[
			"unexpected skip of the decision-service container check",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"container check ran although decision_service was not selected",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "success",
			},
		],
		[
			"full run without decision_service",
			{
				AFFECTED_RESULT: "success",
				FULL: "true",
				G6: "true",
				G15: "true",
				CORE_RESULT: "success",
				CONSUMERS_RESULT: "success",
				POSTGRES_RESULT: "success",
				WORKSPACES_RESULT: "success",
				DECISION_SERVICE: "false",
				CONTAINER_RESULT: "skipped",
			},
		],
		[
			"decision_service without g15",
			{
				AFFECTED_RESULT: "success",
				FULL: "false",
				G6: "false",
				G15: "false",
				CORE_RESULT: "skipped",
				CONSUMERS_RESULT: "skipped",
				POSTGRES_RESULT: "skipped",
				WORKSPACES_RESULT: "skipped",
				DECISION_SERVICE: "true",
				CONTAINER_RESULT: "success",
			},
		],
	]) {
		const res = runScript(env);
		assert.notEqual(res.status, 0, `${label} must fail closed`);
	}

	const experimentOnly = {
		AFFECTED_RESULT: "success",
		FULL: "false",
		G6: "false",
		G15: "false",
		CORE_RESULT: "skipped",
		CONSUMERS_RESULT: "skipped",
		POSTGRES_RESULT: "skipped",
		WORKSPACES_RESULT: "skipped",
		DECISION_SERVICE: "false",
		CONTAINER_RESULT: "skipped",
	};
	for (const [base, selected, result, passes] of [
		[experimentOnly, "true", "success", true],
		[experimentOnly, "true", "skipped", false],
		[experimentOnly, "true", "failure", false],
		[experimentOnly, "true", "cancelled", false],
		[experimentOnly, "false", "success", false],
		[experimentOnly, "", "skipped", false],
		[fullRun, "true", "success", true],
		[fullRun, "false", "skipped", false],
	]) {
		for (const [flag, outcome] of [
			["EXPERIMENT_184", "EXPERIMENT_RESULT"],
			["EXPERIMENT_206", "EXPERIMENT_206_RESULT"],
			["EXPERIMENT_230", "EXPERIMENT_230_RESULT"],
			["EXPERIMENT_WORKFLOW", "EXPERIMENT_WORKFLOW_RESULT"],
		]) {
			const res = runScript({ ...base, [flag]: selected, [outcome]: result });
			assert.equal(res.status === 0, passes, `full=${base.FULL} ${flag}='${selected}' ${result}`);
		}
	}
});

const buildTasks = [
	{ id: "root:build", task: "build", dependsOn: [] },
	{ id: "alone:build", task: "build", dependsOn: [] },
	{ id: "root:fresh", task: "fresh", dependsOn: ["root:build"] },
	{ id: "free:build", task: "build", dependsOn: [] },
	{ id: "a:build", task: "build", dependsOn: ["root:fresh"] },
	{ id: "b:build", task: "build", dependsOn: ["root:fresh"] },
	{ id: "c:build", task: "build", dependsOn: ["root:fresh"] },
	{ id: "d:build", task: "build", dependsOn: ["a:build", "b:build"] },
];

test("builds overlap up to the limit, after the builds they depend on", async () => {
	const running = new Set();
	const done = new Set();
	let most = 0;
	// alone still runs when root ends, so fresh has to wait. b still runs when a and c end, so d has to.
	const slow = new Set(["alone:build", "b:build"]);
	const { results, failures } = await runBuilds(buildTasks, 2, async (task) => {
		for (const id of task.dependsOn) assert.ok(done.has(id), `${task.id} started before ${id}`);
		if (task.task === "fresh") assert.equal(running.size, 0, "fresh runs alone");
		assert.ok(!running.has("root:fresh"), `${task.id} ran beside fresh`);
		running.add(task.id);
		most = Math.max(most, running.size);
		await new Promise((done) => setTimeout(done, slow.has(task.id) ? 20 : 1));
		running.delete(task.id);
		done.add(task.id);
	});
	assert.deepEqual(failures, []);
	assert.equal(most, 2);
	assert.deepEqual(results.map(({ id }) => id).sort(), buildTasks.map(({ id }) => id).sort());
});

const independent = ["a:build", "b:build", "c:build"].map((id) => ({
	id,
	task: "build",
	dependsOn: [],
}));

for (const [limit, expected] of [
	[0, 1],
	[-1, 1],
	[Number.NaN, 1],
	[Number.POSITIVE_INFINITY, 1],
	[0.5, 1],
	[2.9, 2],
]) {
	test(`build limit ${limit} allows ${expected} concurrent builds`, async () => {
		let running = 0;
		let peak = 0;
		const completed = [];
		const { failures } = await runBuilds(independent, limit, async ({ id }) => {
			running++;
			peak = Math.max(peak, running);
			await Promise.resolve();
			running--;
			completed.push(id);
		});
		assert.deepEqual(failures, []);
		assert.deepEqual(
			completed.sort(),
			independent.map(({ id }) => id),
		);
		assert.equal(peak, expected);
	});
}

test("a failed build waits for the running builds and starts no more", async () => {
	const ended = [];
	const { results, failures } = await runBuilds(independent, 2, async (task) => {
		if (task.id === "a:build") throw new Error("a does not compile");
		await new Promise((done) => setTimeout(done, 5));
		ended.push(task.id);
	});
	assert.deepEqual(failures, ["a does not compile"]);
	assert.deepEqual(ended, ["b:build"]);
	assert.deepEqual(
		results.map(({ id, status }) => [id, status]),
		[
			["a:build", "failed"],
			["b:build", "ok"],
		],
	);
	await assert.rejects(
		runBuilds([{ id: "x:build", task: "build", dependsOn: ["y:build"] }], 2, async () => {}),
		/wait for tasks that never run: x:build/,
	);
});

test("every concurrent failure is returned in plan order", async () => {
	const tasks = ["slow:build", "fast:build"].map((id) => ({ id, task: "build", dependsOn: [] }));
	const { results, failures } = await runBuilds(tasks, 2, async (task) => {
		await new Promise((done) => setTimeout(done, task.id === "slow:build" ? 20 : 1));
		throw new Error(`${task.id} does not compile`);
	});
	assert.deepEqual(failures, ["slow:build does not compile", "fast:build does not compile"]);
	assert.deepEqual(
		results.map(({ id, status }) => [id, status]),
		[
			["fast:build", "failed"],
			["slow:build", "failed"],
		],
	);
});

test("a task that throws synchronously fails and does not hang the runner", async () => {
	const tasks = [{ id: "a:build", task: "build", dependsOn: [] }];
	const { results, failures } = await runBuilds(tasks, 2, () => {
		throw new Error("a cannot start");
	});
	assert.deepEqual(failures, ["a cannot start"]);
	assert.deepEqual(
		results.map(({ id, status }) => [id, status]),
		[["a:build", "failed"]],
	);
});
