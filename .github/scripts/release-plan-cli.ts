import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { approvalSummary } from "../../scripts/release/policy";
import { sha256Hex } from "./npm-publish.ts";
import { authorChangeset, loadReleasePlan, prepareRelease } from "./release-plan.ts";

const repoRoot = join(import.meta.dir, "../..");

function flag(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}

/** Whether `path` is `folder` or lies inside it. */
function within(folder: string, path: string): boolean {
	const steps = relative(folder, path);
	return steps !== ".." && !steps.startsWith(`..${sep}`) && !isAbsolute(steps);
}

/** What is at `path`, or undefined when nothing is. `follow` looks through a symbolic link. */
function entryAt(path: string, follow = false) {
	try {
		return follow ? statSync(path) : lstatSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

/** One non-recursive removal: `rmSync` for a file, `rmdirSync` for an empty folder. */
type Removal = { readonly kind: "file" | "folder"; readonly path: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
	return typeof value === "string" && pattern.test(value);
}

function isFilledString(value: unknown): value is string {
	return typeof value === "string" && value !== "";
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

/** Names the first `PlannedRelease` field, apart from `name`, that `prepare` would not write. */
function badReleaseField(release: Record<string, unknown>): string | undefined {
	for (const field of ["directory", "oldVersion", "newVersion"])
		if (!isFilledString(release[field])) return field;
	if (!matches(release.type, /^(?:major|minor|patch|none)$/)) return "type";
	for (const field of ["explicit", "initial"])
		if (typeof release[field] !== "boolean") return field;
	const { changesetIds, peerUpdates } = release;
	if (!Array.isArray(changesetIds) || !changesetIds.every((id) => typeof id === "string"))
		return "changesetIds";
	return isStringRecord(peerUpdates) ? undefined : "peerUpdates";
}

/** Reads an earlier plan. `tarballs` maps each listed file name to its SHA-256 digest. */
function readEarlierPlan(path: string) {
	const refuse = (reason: string) =>
		new Error(`release plan refused: ${path} is not a valid earlier release plan: ${reason}`);
	if (!lstatSync(path).isFile()) throw refuse("it is not a regular file");
	let plan: unknown;
	try {
		plan = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw refuse("it is not readable JSON");
	}
	if (!isRecord(plan)) throw refuse("it is not an object");
	if (plan.schemaVersion !== 1) throw refuse("schemaVersion must be 1");
	if (typeof plan.staged !== "boolean") throw refuse("staged must be a boolean");
	if (typeof plan.seesRoot !== "boolean") throw refuse("seesRoot must be a boolean");
	if (!matches(plan.sourceCommit, /^[0-9a-f]{40}$/))
		throw refuse("sourceCommit must be a full commit ID");
	// `prepare` never writes a refused plan.
	if (plan.refused !== undefined) throw refuse("refused must not be set");
	if (!Array.isArray(plan.releases)) throw refuse("releases must be a list");
	const { patchSha256, artifacts } = plan;
	const tarballs = new Map<string, string>();
	if (plan.releases.length === 0) {
		if (patchSha256 !== undefined)
			throw refuse("patchSha256 must not be set when there are no releases");
		if (artifacts !== undefined && (!Array.isArray(artifacts) || artifacts.length > 0))
			throw refuse("artifacts must be empty when there are no releases");
		return { empty: true, patchSha256, tarballs };
	}

	if (!matches(patchSha256, /^[0-9a-f]{64}$/)) throw refuse("patchSha256 must be a SHA-256 digest");
	const unmatched = new Set<string>();
	for (const release of plan.releases as unknown[]) {
		if (!isRecord(release) || !isFilledString(release.name) || unmatched.has(release.name))
			throw refuse("releases must have unique names");
		const field = badReleaseField(release);
		if (field) throw refuse(`${release.name} has a missing or invalid ${field}`);
		unmatched.add(release.name);
	}
	if (!Array.isArray(artifacts) || artifacts.length !== unmatched.size)
		throw refuse("artifacts must list one tarball for each release");
	for (const artifact of artifacts as unknown[]) {
		if (
			!isRecord(artifact) ||
			typeof artifact.name !== "string" ||
			!unmatched.delete(artifact.name)
		)
			throw refuse("each artifact must belong to one release");
		if (!matches(artifact.sha256, /^[0-9a-f]{64}$/))
			throw refuse(`${artifact.name} must have a SHA-256 digest`);
		if (!isStringRecord(artifact.ranges))
			throw refuse(`${artifact.name} must have ranges that map names to strings`);
		if (!matches(artifact.file, /^tarballs[\\/][^\\/]+\.tgz$/))
			throw refuse(`${artifact.name} must be a .tgz file directly in tarballs`);
		const file = artifact.file.slice("tarballs/".length);
		if (tarballs.has(file)) throw refuse(`${artifact.file} is listed twice`);
		tarballs.set(file, artifact.sha256);
	}
	return { empty: false, patchSha256, tarballs };
}

/**
 * Refuses a folder that holds anything except what an earlier `prepare` wrote there.
 * Returns what to remove, in order. A listed file may be missing, so a removal can be resumed.
 */
function verifyEarlierOutput(folder: string): Removal[] {
	const planPath = join(folder, "release-plan.json");
	const plan = readEarlierPlan(planPath);
	const unexpected = (path: string) =>
		new Error(`release plan refused: ${path} does not belong to the earlier release plan`);
	const requireDigest = (path: string, digest: string | undefined) => {
		if (digest === undefined || !lstatSync(path).isFile()) throw unexpected(path);
		if (sha256Hex(readFileSync(path)) !== digest)
			throw new Error(`release plan refused: ${path} does not match the earlier release plan`);
	};
	const tarballs: Removal[] = [];
	const patch: Removal[] = [];
	const folders: Removal[] = [];
	for (const name of readdirSync(folder)) {
		const path = join(folder, name);
		if (name === "release-plan.json") continue;
		if (!plan.empty && name === "release.patch") {
			requireDigest(path, plan.patchSha256);
			patch.push({ kind: "file", path });
		} else if (!plan.empty && name === "tarballs" && lstatSync(path).isDirectory()) {
			for (const file of readdirSync(path)) {
				requireDigest(join(path, file), plan.tarballs.get(file));
				tarballs.push({ kind: "file", path: join(path, file) });
			}
			folders.push({ kind: "folder", path });
		} else {
			throw unexpected(path);
		}
	}
	// The verified artifact files and the empty tarballs folder go before the plan, so --out
	// stays resumable: after any interruption it holds a valid plan, is empty, or is gone.
	return [
		...tarballs,
		...patch,
		...folders,
		{ kind: "file", path: planPath },
		{ kind: "folder", path: folder },
	];
}

/** `prepare` clears --out first, so refuse every folder that is not an earlier output. */
function refuseUnsafeOutput(out: string): Removal[] {
	if (entryAt(out)?.isSymbolicLink()) {
		throw new Error("release plan refused: --out must not be a symbolic link");
	}
	// The closest path that exists decides where a new folder would really be created.
	let existing = out;
	while (!entryAt(existing)) {
		const parent = dirname(existing);
		if (parent === existing) break;
		existing = parent;
	}
	if (!entryAt(existing, true)?.isDirectory()) {
		throw new Error(`release plan refused: ${existing} is not a folder`);
	}
	// The native call also restores the stored letter case of the part that exists.
	const root = realpathSync.native(repoRoot);
	const target = join(realpathSync.native(existing), relative(existing, out));
	if (within(target, root)) {
		throw new Error("release plan refused: --out must not contain the checkout");
	}
	if (target.split(sep).some((part) => part.toLowerCase() === ".git")) {
		throw new Error("release plan refused: --out must not hold Git data");
	}
	if (existing !== out) return [];
	const entries = readdirSync(target);
	if (entries.length === 0) return [{ kind: "folder", path: target }];
	if (!entries.includes("release-plan.json")) {
		throw new Error(
			`release plan refused: --out ${out} is not empty and holds no release-plan.json; choose another folder or empty it yourself`,
		);
	}
	return verifyEarlierOutput(target);
}

/** Checks --out again, then removes only what that check listed. Nothing here is recursive. */
function clearVerifiedOutput(out: string) {
	for (const step of refuseUnsafeOutput(out)) {
		if (step.kind === "file") rmSync(step.path);
		else rmdirSync(step.path);
	}
}

const [command, ...argv] = process.argv.slice(2);
if (command === "add") {
	const empty = argv.includes("--empty");
	const initial = argv.includes("--initial");
	const name = flag(argv, "--package");
	const type = flag(argv, "--type") ?? (initial ? "none" : undefined);
	const summary = flag(argv, "--summary") ?? "";
	if (!empty && (!name || !type)) {
		throw new Error(
			"Usage: release-plan.ts add --package <name> --type major|minor|patch|none --summary <text>",
		);
	}
	if (type !== undefined && !["major", "minor", "patch", "none"].includes(type)) {
		throw new Error(`release plan refused: ${type} is not a changeset type`);
	}
	const path = await authorChangeset(repoRoot, {
		empty,
		summary: initial && !summary.startsWith("initial:") ? `initial: ${summary}` : summary,
		releases:
			empty || !name || !type ? [] : [{ name, type: type as "major" | "minor" | "patch" | "none" }],
	});
	console.log(relative(repoRoot, path));
} else if (command === "status") {
	const loaded = await loadReleasePlan(repoRoot);
	rmSync(loaded.staging, { recursive: true, force: true });
	console.log(JSON.stringify(loaded.document, null, 2));
} else if (command === "prepare") {
	const out = resolve(flag(argv, "--out") ?? join(repoRoot, "release-prep"));
	refuseUnsafeOutput(out);
	// Both manual workflows enter here, including when the maintainer's local
	// preflight was skipped. Keep stdout reserved for the JSON release plan.
	execFileSync(process.execPath, ["run", "verify:docs"], {
		cwd: repoRoot,
		stdio: ["ignore", 2, 2],
	});
	// That script runs other code, so --out may have changed since the first check.
	clearVerifiedOutput(out);
	const plan = await prepareRelease(repoRoot, out);
	if (process.env.GITHUB_STEP_SUMMARY && plan.releases.length)
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, approvalSummary(plan));
	console.log(JSON.stringify(plan, null, 2));
} else {
	throw new Error("Usage: release-plan.ts add|status|prepare");
}
