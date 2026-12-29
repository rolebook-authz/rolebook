/** Pure workspace task graph. affected.json stays a selection policy; this module orders work. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The shard weight of a workspace: its measured seconds, or else its number of `*.test.ts` files
 * under `<root>/<directory>/tests` (minimum 1), which take about a second each at most.
 */
export function workspaceTestWeight(root, directory, seconds) {
	if (seconds !== undefined) return seconds;
	const testsDir = join(root, directory, "tests");
	if (!existsSync(testsDir)) return 1;
	let count = 0;
	for (const entry of readdirSync(testsDir, { recursive: true })) {
		if (String(entry).endsWith(".test.ts")) count += 1;
	}
	return Math.max(1, count);
}

const workspaceKeys = new Set(["seconds", "testArgs", "parallel", "apart"]);
const partKeys = new Set(["files", "seconds", "owns", "coverageTests"]);
// Directory names cannot contain dots, so each file has exactly one accepted spelling.
const testFile = /^(?:[\w-]+\/)*[\w.-]+\.test\.tsx?$/;
const sourceFile = /^src\/(?:[\w-]+\/)*[\w.-]+\.tsx?$/;
const coverageTestFile = /^tests\/(?:[\w-]+\/)*[\w.-]+\.test\.tsx?$/;

function rejectUnknownKeys(value, allowed, label) {
	const unknown = Object.keys(value).filter((key) => !allowed.has(key));
	if (unknown.length > 0) throw new Error(`${label} has unknown keys: ${unknown.join(", ")}.`);
}

/** RegExp.test converts its argument to a string, so check the type first. */
function isPlainPath(value, pattern) {
	return (
		typeof value === "string" &&
		pattern.test(value) &&
		!value.split("/").some((segment) => segment === "." || segment === "..")
	);
}

/**
 * Test files that run apart from their package's coverage run, one entry per shard item.
 *
 * `table` is `.github/ci/test-parts.json`. A package lists the files that leave its coverage run in
 * `apart`. Every source file has exactly one run in which it must meet the package's threshold: the
 * part that `owns` it, or else the coverage run. That is stricter than the whole suite, because Bun
 * applies a threshold to each source file. Bun reports only the files a run loads, so each such
 * package has a `tests/sources-loaded.test.ts` that loads all of them.
 * Only `files` leave the package run. A part can repeat specific tests from that run in
 * `coverageTests` when they exercise other branches of a source it owns.
 */
export function testParts(table) {
	const parts = [];
	for (const [name, workspace] of Object.entries(table)) {
		rejectUnknownKeys(workspace, workspaceKeys, name);
		const { apart = [] } = workspace;
		const seen = new Set();
		const owned = new Set();
		const repeated = new Set();
		for (const [index, part] of apart.entries()) {
			rejectUnknownKeys(part, partKeys, `${name} test part ${index + 1}`);
			const { files, seconds, owns = [], coverageTests = [] } = part;
			if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
				throw new Error(`${name} test part seconds must be a positive finite number.`);
			if (!Array.isArray(files) || files.length === 0)
				throw new Error(`${name} has a test part without files.`);
			for (const file of files) {
				if (!isPlainPath(file, testFile))
					throw new Error(`${name} test part names ${file}, which is not a plain test file path.`);
				if (seen.has(file)) throw new Error(`${name} lists ${file} in two test parts.`);
				seen.add(file);
			}
			if (!Array.isArray(owns)) throw new Error(`${name} needs a list of owned source files.`);
			for (const file of owns) {
				if (!isPlainPath(file, sourceFile))
					throw new Error(`${name} test part owns ${file}, which is not a plain source path.`);
				if (owned.has(file)) throw new Error(`${name} has two test parts that own ${file}.`);
				owned.add(file);
			}
			if (!Array.isArray(coverageTests) || new Set(coverageTests).size !== coverageTests.length)
				throw new Error(`${name} needs a list of distinct coverage tests.`);
			for (const file of coverageTests) {
				if (!isPlainPath(file, coverageTestFile) || file === "tests/sources-loaded.test.ts")
					throw new Error(`${name} has an invalid coverage test: ${file}.`);
				repeated.add(file);
			}
			if (coverageTests.length > 0 && owns.length === 0)
				throw new Error(`${name} repeats tests in a part that owns no source file.`);
			parts.push({
				id: `${name}:tests-${index + 1}`,
				package: name,
				files: [...files, ...coverageTests],
				owns,
				weight: seconds,
			});
		}
		for (const file of repeated)
			if (seen.has(file))
				throw new Error(`${name} repeats ${file} outside the package coverage run.`);
	}
	return parts;
}

/** Exclude only the tests assigned to separate parts from the package coverage run. */
export function apartPattern(table, name) {
	const files = (table[name]?.apart ?? []).flatMap((part) => part.files);
	return files.length > 1 ? `{${files.join(",")}}` : (files[0] ?? "");
}

/** Every dependency a manifest declares, of any kind, by package name. */
export function workspaceDependencies(pkg) {
	return {
		...pkg.dependencies,
		...pkg.devDependencies,
		...pkg.optionalDependencies,
		...pkg.peerDependencies,
	};
}

const productionFields = ["dependencies", "optionalDependencies", "peerDependencies"];
const allFields = [...productionFields, "devDependencies"];
const taskRank = { build: 0, fresh: 1, verify: 2 };

function localDeps(pkg, byName, fields) {
	const deps = [];
	for (const field of fields) {
		for (const [name, range] of Object.entries(pkg[field] ?? {})) {
			if (typeof range !== "string") {
				throw new Error(`${pkg.name} ${field}.${name} is not a string range.`);
			}
			if (byName.has(name)) deps.push({ name, field });
		}
	}
	return deps;
}

function taskId(pkg, task) {
	return `${pkg.name}:${task}`;
}

/**
 * @param {readonly {name: string, directory: string, dependencies?: object, devDependencies?: object, optionalDependencies?: object, peerDependencies?: object, scripts?: object}[]} packages
 * @param {readonly string[]} selectedNames
 * @param {{ devBuild?: readonly string[], exampleBuilds?: Record<string, readonly string[]> }} [policy]
 * @param {{ buildOnly?: boolean }} [options] buildOnly plans the selected builds and the builds
 *   they need, with no verify tasks, so packages without a verify script can be selected.
 */
export function planTasks(packages, selectedNames, policy = {}, options = {}) {
	const byName = new Map();
	for (const pkg of packages) {
		if (byName.has(pkg.name)) throw new Error(`Duplicate workspace name ${pkg.name}.`);
		byName.set(pkg.name, pkg);
	}
	const unknown = selectedNames.filter((name) => !byName.has(name));
	if (unknown.length > 0) throw new Error(`Unknown package ${unknown.join(", ")}.`);
	const devBuild = new Set(policy.devBuild ?? []);
	const root = packages.find((pkg) => pkg.directory === ".");
	/** @type {Map<string, {id: string, package: string, directory: string, task: string, dependsOn: string[], reason: string[]}>} */
	const tasks = new Map();
	const add = (pkg, task) => {
		const id = taskId(pkg, task);
		if (tasks.has(id)) return tasks.get(id);
		if (task === "build" && !pkg.scripts?.build)
			throw new Error(`${pkg.name} has no build script.`);
		if (task === "verify" && pkg.directory !== "." && !pkg.scripts?.verify) {
			throw new Error(`${pkg.name} has no verify script.`);
		}
		const created = {
			id,
			package: pkg.name,
			directory: pkg.directory,
			task,
			dependsOn: [],
			reason: [],
		};
		tasks.set(id, created);
		return created;
	};
	const depend = (task, pkg, dep, field) => {
		const target = byName.get(dep.name);
		const depTask = target.directory === "." ? "fresh" : "build";
		add(target, "build");
		if (depTask === "fresh") add(target, "fresh");
		const id = taskId(target, depTask);
		if (!task.dependsOn.includes(id)) {
			task.dependsOn.push(id);
			task.reason.push(`${pkg.name} ${field} -> ${id}`);
		}
	};

	for (const name of selectedNames) {
		const pkg = byName.get(name);
		const build = add(pkg, "build");
		for (const field of devBuild.has(pkg.name) ? allFields : productionFields) {
			for (const dep of localDeps(pkg, byName, [field])) depend(build, pkg, dep, field);
		}
		if (options.buildOnly) continue;
		const verify = add(pkg, "verify");
		if (pkg.directory === ".") {
			const fresh = add(pkg, "fresh");
			fresh.dependsOn.push(taskId(pkg, "build"));
			fresh.reason.push("compare installed root dist with the clean build");
			verify.dependsOn.push(taskId(pkg, "fresh"));
			verify.reason.push("root verify waits for the installed copy to match dist");
		} else {
			verify.dependsOn.push(taskId(pkg, "build"));
			verify.reason.push("verify runs the package script after its build");
		}
		for (const dep of localDeps(pkg, byName, allFields)) depend(verify, pkg, dep, dep.field);
		for (const name of policy.exampleBuilds?.[pkg.name] ?? [])
			depend(verify, pkg, { name }, "application recipe");
	}
	// Build tasks discovered while wiring one package must get their own edges too.
	let grew = true;
	while (grew) {
		grew = false;
		const current = [];
		for (const task of tasks.values()) current.push(task);
		for (const task of current) {
			if (task.task !== "build") continue;
			const pkg = byName.get(task.package);
			const size = tasks.size;
			const fields = devBuild.has(pkg.name) ? allFields : productionFields;
			for (const field of fields) {
				for (const dep of localDeps(pkg, byName, [field])) depend(task, pkg, dep, field);
			}
			if (tasks.size !== size) grew = true;
		}
	}
	if (root && tasks.has(taskId(root, "fresh"))) {
		const fresh = tasks.get(taskId(root, "fresh"));
		if (!fresh.dependsOn.includes(taskId(root, "build"))) {
			fresh.dependsOn.push(taskId(root, "build"));
			fresh.reason.push("freshness follows the root build");
		}
	}
	return {
		schemaVersion: 1,
		selected: [...new Set(selectedNames)].sort(),
		tasks: topological(tasks),
	};
}

function topological(tasks) {
	const ordered = [];
	const state = new Map();
	const visit = (id, stack) => {
		const mark = state.get(id);
		if (mark === "done") return;
		if (mark === "visiting") {
			const start = stack.indexOf(id);
			const cycle = stack.slice(start);
			const details = cycle
				.map((node, index) => {
					const task = tasks.get(node);
					const next = cycle[index + 1] ?? id;
					const reason =
						task?.reason.find((item) => item.includes(next)) ?? task?.reason[0] ?? "task edge";
					return `${node} [${reason}]`;
				})
				.join(" -> ");
			throw new Error(`Workspace task cycle: ${details}`);
		}
		state.set(id, "visiting");
		stack.push(id);
		const task = tasks.get(id);
		for (const dep of [...task.dependsOn].sort()) visit(dep, stack);
		stack.pop();
		state.set(id, "done");
		ordered.push(task);
	};
	const ids = [...tasks.keys()].sort((left, right) => {
		const [leftName, leftTask] = left.split(":");
		const [rightName, rightTask] = right.split(":");
		if (leftName === rightName) return taskRank[leftTask] - taskRank[rightTask];
		return leftName < rightName ? -1 : 1;
	});
	for (const id of ids) visit(id, []);
	return ordered;
}

/** Relative path to content digest. A path present on only one side is stale. */
export function compareTrees(left, right) {
	const stale = [];
	const paths = new Set([...left.keys(), ...right.keys()]);
	for (const path of [...paths].sort()) {
		if (!left.has(path) || !right.has(path) || left.get(path) !== right.get(path)) stale.push(path);
	}
	return stale;
}

/**
 * Parses a 1-based `<index>/<total>` shard specifier (e.g. `1/3`).
 *
 * @param {string} spec
 * @returns {{ index: number, total: number }}
 */
export function parseShardSpec(spec) {
	const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec);
	if (!match) {
		throw new Error(`Invalid --shard value "${spec}": expected <index>/<total> (e.g. 1/3).`);
	}
	const index = Number(match[1]);
	const total = Number(match[2]);
	if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || index > total) {
		throw new Error(`Invalid --shard value "${spec}": index must be between 1 and ${total}.`);
	}
	return { index, total };
}

/**
 * Deterministically partitions packages across `total` shards using greedy LPT balancing by
 * `weight` descending (tie-breaking by `name` ascending and lowest shard index). Every package
 * lands in exactly one shard, so the union across `1..total` covers the full input set.
 *
 * @param {readonly { name: string, weight?: number }[]} items
 * @param {number} index 1-based shard number
 * @param {number} total total number of shards
 * @returns {string[]} selected package names in deterministic alphabetical order
 */
export function shardPackages(items, index, total) {
	if (!Number.isInteger(total) || total < 1) {
		throw new Error(`Invalid shard total ${total}: expected a positive integer.`);
	}
	if (!Number.isInteger(index) || index < 1 || index > total) {
		throw new Error(`Invalid shard index ${index}/${total}: expected 1..${total}.`);
	}
	const ordered = [...items].sort((left, right) => {
		const weightDiff = (right.weight ?? 1) - (left.weight ?? 1);
		if (weightDiff !== 0) return weightDiff;
		return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
	});
	const loads = Array.from({ length: total }, () => 0);
	const buckets = Array.from({ length: total }, () => []);
	for (const item of ordered) {
		let best = 0;
		for (let i = 1; i < total; i += 1) {
			if (loads[i] < loads[best]) best = i;
		}
		buckets[best].push(item.name);
		loads[best] += Math.max(1, item.weight ?? 1);
	}
	return buckets[index - 1].sort();
}

/**
 * Runs build and fresh tasks as soon as the tasks they depend on have finished, at most `limit` at a
 * time. A fresh task may reinstall node_modules, so it runs alone. After a failure no task starts,
 * and once the running tasks have ended every failure message is returned, in the order of `tasks`.
 *
 * @template {{id: string, task: string, dependsOn: string[]}} T
 * @param {readonly T[]} tasks
 * @param {number} limit
 * @param {(task: T) => Promise<void>} execute
 * @returns {Promise<{results: {id: string, status: string, durationMs: number}[], failures: string[]}>}
 */
export async function runBuilds(tasks, limit, execute) {
	const max = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1;
	const results = [];
	const waiting = new Set(tasks);
	const finished = new Set();
	const running = new Map();
	const failed = new Map();
	const start = async (task) => {
		// Let the caller record the task as running first, even if `execute` throws synchronously.
		await Promise.resolve();
		const started = performance.now();
		let status = "ok";
		try {
			await execute(task);
			finished.add(task.id);
		} catch (error) {
			status = "failed";
			failed.set(task.id, error instanceof Error ? error.message : String(error));
		}
		results.push({ id: task.id, status, durationMs: Math.round(performance.now() - started) });
		running.delete(task.id);
	};
	while (true) {
		for (const task of waiting) {
			if (failed.size > 0 || running.size >= max) break;
			if (!task.dependsOn.every((id) => finished.has(id))) continue;
			// Start nothing else before a fresh task that is ready, or it could wait until the end.
			if (task.task === "fresh" && running.size > 0) break;
			waiting.delete(task);
			running.set(task.id, start(task));
			if (task.task === "fresh") break;
		}
		if (running.size === 0) break;
		await Promise.race(running.values());
	}
	if (failed.size === 0 && waiting.size > 0)
		throw new Error(
			`Builds wait for tasks that never run: ${[...waiting].map((task) => task.id)}.`,
		);
	const failures = tasks.filter(({ id }) => failed.has(id)).map(({ id }) => failed.get(id));
	return { results, failures };
}
