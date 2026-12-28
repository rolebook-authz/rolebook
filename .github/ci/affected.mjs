/* global console, process */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { workspaceDependencies } from "./workspace-graph.mjs";

export { workspaceDependencies };

const isUnder = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);

/** What the affected lint reads for the selected components and core-only paths. */
export function lintPaths(selected, policy, corePaths = []) {
	return [
		...new Set([
			...[...selected].flatMap((folder) => (folder === "." ? (policy.rootPaths ?? []) : [folder])),
			...corePaths,
		]),
	].filter((folder) => /^[\w./-]+$/.test(folder));
}

export function select(paths, policy, manifests) {
	const governance = new Set(policy.governance ?? []);
	const coreOnly = policy.coreOnly ?? [];
	const coreOnlySet = new Set(coreOnly);
	const coreOnlyExclude = policy.coreOnlyExclude ?? [];
	// A change to CI itself can change what any check does, so it runs every check. Only the listed
	// governance files and exact core-only files under .github/ are exempt; an unknown path is not.
	const full =
		paths === null ||
		paths.some(
			(path) => path.startsWith(".github/") && !governance.has(path) && !coreOnlySet.has(path),
		);
	const selected = new Set(full ? Object.keys(policy.components) : []);
	let dependencies = full;
	let root = full;
	const corePaths = new Set();
	for (const path of full ? [] : paths) {
		// The changeset-check job validates every changeset on every pull request.
		if (governance.has(path) || /^\.changeset\/[^/]+\.md$/.test(path)) continue;
		const explicit = Object.entries(policy.inputs ?? {}).filter(([prefix]) =>
			isUnder(path, prefix),
		);
		const component = Object.keys(policy.components)
			.sort((a, b) => b.length - a.length)
			.find((prefix) => prefix !== "." && path.startsWith(`${prefix}/`));
		// Root files covered by core. Explicit inputs and components have their own routing.
		const exactCore = coreOnlySet.has(path) ? path : undefined;
		const prefixCore =
			!coreOnlyExclude.some((prefix) => isUnder(path, prefix)) &&
			coreOnly.find((prefix) => !prefix.startsWith(".github/") && isUnder(path, prefix));
		const core = explicit.length === 0 && !component && (exactCore || prefixCore);
		if (core) {
			corePaths.add(core);
			// Exact files can also need a native check without losing the root tests.
			for (const target of policy.coreConsumers?.[path] ?? []) selected.add(target);
			continue;
		}
		// Native dependency manifests belong to their own toolchain, not JavaScript dependency checks.
		const native =
			Object.entries(policy.components).some(
				([prefix, config]) => config.native && path.startsWith(`${prefix}/`),
			) ||
			(explicit.length > 0 &&
				explicit.every(([, targets]) =>
					targets.every((target) => policy.components[target]?.native === true),
				));
		if (
			!native &&
			(/(^|\/)(package\.json|bun\.lockb?|package-lock\.json|Cargo\.(toml|lock)|pnpm-lock\.yaml)$/.test(
				path,
			) ||
				/^(patches|scripts\/dependency-patches)\//.test(path))
		)
			dependencies = true;
		for (const [, targets] of explicit) for (const target of targets) selected.add(target);
		if (explicit.length) continue;
		if (
			/^(docs\/|internal\/|tasks\/)/.test(path) ||
			/^(README\.md|AGENTS\.md|CHANGELOG\.md|LICENSE(\.md|\.txt)?)$/.test(path)
		)
			continue;
		if ((policy.excluded ?? []).some((prefix) => isUnder(path, prefix))) continue;
		if (component) selected.add(component);
		// No other root file selects an ownChangesOnly component. Its own files still count as root files.
		if (!component || policy.components[component].ownChangesOnly) {
			root = true;
			for (const [folder, config] of Object.entries(policy.components))
				if (!config.native && !config.ownChangesOnly) selected.add(folder);
		}
	}
	// The manifests are read from this checkout, never a saved copy of its checks.
	const byName = new Map(Object.entries(manifests).map(([folder, pkg]) => [pkg.name, folder]));
	let added;
	do {
		added = false;
		for (const [folder, pkg] of Object.entries(manifests)) {
			const deps = workspaceDependencies(pkg);
			if (
				!selected.has(folder) &&
				Object.keys(deps).some((name) => selected.has(byName.get(name)))
			) {
				selected.add(folder);
				added = true;
			}
		}
		for (const [source, targets] of Object.entries(policy.consumers ?? {}))
			if (selected.has(source))
				for (const target of targets)
					if (!selected.has(target)) {
						selected.add(target);
						added = true;
					}
	} while (added);
	const build = new Set(selected);
	do {
		added = false;
		// oxlint-disable-next-line unicorn/no-useless-spread -- iterate over a snapshot: the loop adds to build
		for (const folder of [...build]) {
			const pkg = manifests[folder] ?? {};
			const deps = workspaceDependencies(pkg);
			for (const name of Object.keys(deps)) {
				const target = byName.get(name);
				if (target && !build.has(target)) {
					build.add(target);
					added = true;
				}
			}
		}
	} while (added);
	// Workspaces a selected package builds against but whose own checks are not selected. Their
	// checks would have built them, so CI builds them first, dependencies before dependents.
	const prerequisites = [];
	const pending = [...build].filter(
		(folder) => !selected.has(folder) && (!policy.workspaces || policy.workspaces.includes(folder)),
	);
	while (pending.length > 0) {
		const index = pending.findIndex((folder) => {
			const pkg = manifests[folder] ?? {};
			const deps = workspaceDependencies(pkg);
			return !Object.keys(deps).some((name) => pending.includes(byName.get(name)));
		});
		if (index === -1) throw new Error(`Workspace dependency cycle among ${pending.join(", ")}`);
		prerequisites.push(...pending.splice(index, 1));
	}
	const result = {
		full,
		changes: full || paths.length > 0,
		code: selected.size > 0 || root || corePaths.size > 0,
		dependencies,
		root,
	};
	for (const [key, group] of Object.entries(policy.groups)) {
		const chosen = group.build ? build : selected;
		result[key] =
			full ||
			(group.changes && result.changes) ||
			(group.dependencies && dependencies) ||
			(group.root && root) ||
			(group.core && corePaths.size > 0) ||
			group.components.some((folder) => chosen.has(folder));
	}
	result.paths = lintPaths(selected, policy, corePaths).join(" ");
	result.selected = [...selected].sort();
	result.prerequisites = prerequisites.filter((folder) => /^[\w./-]+$/.test(folder)).join(" ");
	return result;
}

/** The SHA of a commit, followed by the SHAs of its parents. */
export function withParents(revision, cwd) {
	const args = ["rev-list", "--parents", "-n", "1", revision, "--"];
	return execFileSync("git", args, { cwd }).toString().trim().split(" ");
}

/**
 * The commit a merge group's own change starts from: the first parent of its merge commit. The queue
 * builds each entry on the one before it, so that parent is `main` or the previous entry. Throws
 * unless the checkout and the payload describe the same two-parent merge into `main`. There is no
 * fallback, because another base could hide part of the change from the checks.
 */
function mergeGroupBase(event, cwd) {
	const group = event.merge_group ?? {};
	const [head, ...parents] = withParents("HEAD", cwd);
	if (
		head !== group.head_sha ||
		parents.length !== 2 ||
		parents[0] !== group.base_sha ||
		group.base_ref !== "refs/heads/main"
	)
		throw new Error(
			`The checkout is not the merge group in the event: ${JSON.stringify({
				HEAD: head,
				parents,
				head_sha: group.head_sha ?? null,
				base_sha: group.base_sha ?? null,
				base_ref: group.base_ref ?? null,
			})}`,
		);
	return parents[0];
}

/** The paths this run has to check (null for all of them) and the commit they are compared with. */
export function changedPaths(eventName, event, cwd = process.cwd(), full = false) {
	// First, so that a full run cannot skip the merge group checks.
	let base = eventName === "merge_group" ? mergeGroupBase(event, cwd) : "";
	if (full && eventName !== "pull_request") return { paths: null, base };
	if (eventName === "workflow_dispatch" || eventName === "schedule") return { paths: null, base };
	base ||= event.pull_request?.base?.sha ?? "";
	if (!/^[a-f0-9]{40}$/.test(base))
		throw new Error(
			"Cannot select affected checks: missing pull request base SHA. Full CI requires manual dispatch.",
		);
	// On a merge group the base is a parent of HEAD, so this is exactly what the entry adds to it.
	const paths = execFileSync(
		"git",
		["diff", "--no-renames", "--name-only", "-z", `${base}...HEAD`, "--"],
		{ cwd },
	)
		.toString()
		.split("\0")
		.filter(Boolean);
	return { paths, base };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const policy = JSON.parse(readFileSync(".github/ci/affected.json", "utf8"));
	const manifests = {};
	for (const [folder, config] of Object.entries(policy.components))
		if (config.manifest) manifests[folder] = JSON.parse(readFileSync(config.manifest, "utf8"));
	const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
	const { paths, base } = changedPaths(
		process.env.GITHUB_EVENT_NAME,
		event,
		process.cwd(),
		process.env.CI_FULL === "true",
	);
	if (event.merge_group) {
		const { head_sha: head, head_ref: ref } = event.merge_group;
		console.log(`Merge group ${JSON.stringify({ head, base, ref })}`);
	}
	const scope = { ...select(paths, policy, manifests), base };
	if (policy.browserMatrix) {
		const { browserMatrix } = await import(new URL(policy.browserMatrix, import.meta.url));
		Object.assign(scope, browserMatrix(String(scope.website), String(scope.app)));
	}
	console.log(JSON.stringify(scope, null, 2));
	if (process.env.GITHUB_OUTPUT)
		for (const [key, value] of Object.entries(scope))
			appendFileSync(
				process.env.GITHUB_OUTPUT,
				`${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}\n`,
			);
}
