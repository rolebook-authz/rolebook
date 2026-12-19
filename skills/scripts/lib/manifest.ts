import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Failure that names the file and the reason. The CLI prints it and exits 1. */
export class BuildFailure extends Error {
	readonly file: string;
	readonly reason: string;

	constructor(file: string, reason: string) {
		super(`${file}: ${reason}`);
		this.name = "BuildFailure";
		this.file = file;
		this.reason = reason;
	}
}

export const SKILLS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REPO_ROOT = resolve(SKILLS_ROOT, "..");

export const CANONICAL_SKILLS = [
	"rolebook-setup",
	"rolebook-add-sharing",
	"rolebook-add-screens",
	"rolebook-write-roles",
	"rolebook-debug-denial",
	"rolebook-launch-review",
	"rolebook-mount-api",
	"rolebook-custom-roles",
	"rolebook-operate-sharing",
	"rolebook-write-adapter",
] as const;

/** Workspace package directory relative to `skills/`. */
export const PACKAGE_DIRS: Readonly<Record<string, string>> = {
	"@rolebook/core": "..",
	"@rolebook/sharing": "../packages/sharing",
	"@rolebook/sharing-postgres": "../packages/sharing-postgres",
	"@rolebook/sharing-sqlite": "../packages/sharing-sqlite",
	"@rolebook/better-auth": "../packages/better-auth",
	"@rolebook/sharing-better-auth": "../packages/sharing-better-auth",
	"@rolebook/sharing-clerk": "../packages/sharing-clerk",
	"@rolebook/sharing-workos": "../packages/sharing-workos",
	"@rolebook/teams": "../packages/teams",
	"@rolebook/http": "../packages/http",
	"@rolebook/server": "../packages/server",
	"@rolebook/client": "../packages/client",
	"@rolebook/sharing-testkit": "../packages/sharing-testkit",
};

export interface BundleInfo {
	readonly name: string;
	readonly version: string;
	readonly description: string;
	readonly homepage: string;
	readonly repository: string;
	readonly author: { readonly name: string; readonly url: string };
	readonly keywords: readonly string[];
}

export interface Requirement {
	readonly id: string;
	readonly package: string;
	readonly range: string;
	/** Additional peer constraint when installing this package alongside SQLite. */
	readonly sqliteRange?: string;
	readonly label: string;
	readonly words: readonly string[];
}

export interface SkillSpec {
	readonly name: string;
	readonly title: string;
	readonly requires: readonly string[];
	readonly requiresAny: readonly (readonly string[])[];
}

export interface Manifest {
	readonly bundle: BundleInfo;
	readonly requirements: readonly Requirement[];
	readonly skills: readonly SkillSpec[];
	readonly components: Readonly<Record<string, never>>;
}

export interface Resolution {
	readonly resolved: boolean;
	readonly lowest?: string;
	readonly highest?: string;
}

export type Resolver = (requirement: Requirement) => Promise<Resolution>;

export type Mode = "workspace" | "release";

const REQUIREMENT_ID = /^[a-z0-9-]{1,40}$/;
const SKILL_NAME = /^rolebook-[a-z0-9]+(-[a-z0-9]+)*$/;
const REPOSITORY = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

interface RawRequirement {
	readonly package?: unknown;
	readonly range?: unknown;
	readonly sqliteRange?: unknown;
	readonly label?: unknown;
	readonly words?: unknown;
}

interface RawSkill {
	readonly title?: unknown;
	readonly requires?: unknown;
	readonly requiresAny?: unknown;
}

function fail(file: string, reason: string): never {
	throw new BuildFailure(file, reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, file: string, label: string): string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
		fail(file, `${label} must be an array of strings`);
	}
	return value;
}

/** A range has explicit bounds and is accepted by `Bun.semver.satisfies`. */
export function validRange(range: string): boolean {
	if (/[\^~*xX]/.test(range)) return false;
	if (!range.includes(">=") || !range.includes("<")) return false;
	try {
		Bun.semver.satisfies("0.0.0", range);
		return true;
	} catch {
		return false;
	}
}

export function loadManifest(file: string): Manifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		fail(file, error instanceof Error ? error.message : "manifest is not JSON");
	}
	if (!isRecord(parsed)) fail(file, "manifest must be an object");
	const bundleRaw = parsed.bundle;
	if (!isRecord(bundleRaw)) fail(file, "bundle must be an object");
	const author = bundleRaw.author;
	if (!isRecord(author) || typeof author.name !== "string" || typeof author.url !== "string") {
		fail(file, "bundle.author must be { name, url }");
	}
	for (const key of ["name", "version", "description", "homepage", "repository"] as const) {
		if (typeof bundleRaw[key] !== "string" || bundleRaw[key] === "") {
			fail(file, `bundle.${key} must be a non-empty string`);
		}
	}
	const keywords = stringList(bundleRaw.keywords, file, "bundle.keywords");
	const repository = bundleRaw.repository as string;
	if (!REPOSITORY.test(repository)) fail(file, "bundle.repository is not a GitHub repository URL");
	const bundle: BundleInfo = {
		name: bundleRaw.name as string,
		version: bundleRaw.version as string,
		description: bundleRaw.description as string,
		homepage: bundleRaw.homepage as string,
		repository,
		author: { name: author.name, url: author.url },
		keywords,
	};

	if (!isRecord(parsed.requirements)) fail(file, "requirements must be an object");
	const requirements: Requirement[] = [];
	for (const [id, raw] of Object.entries(parsed.requirements)) {
		if (!REQUIREMENT_ID.test(id)) fail(file, `requirement id ${id} is invalid`);
		if (!isRecord(raw)) fail(file, `requirement ${id} must be an object`);
		const requirement = raw as RawRequirement;
		if (typeof requirement.package !== "string" || requirement.package === "") {
			fail(file, `requirement ${id} package must be a non-empty string`);
		}
		if (typeof requirement.range !== "string" || !validRange(requirement.range)) {
			fail(file, `requirement ${id} range must use explicit bounds`);
		}
		if (
			typeof requirement.label !== "string" ||
			requirement.label.length < 1 ||
			requirement.label.length > 40
		) {
			fail(file, `requirement ${id} label must be 1-40 characters`);
		}
		const { sqliteRange } = requirement;
		if (
			sqliteRange !== undefined &&
			(typeof sqliteRange !== "string" || !validRange(sqliteRange))
		) {
			fail(file, `requirement ${id} sqliteRange must use explicit bounds`);
		}
		const words = stringList(requirement.words, file, `requirement ${id} words`);
		requirements.push({
			id,
			package: requirement.package,
			range: requirement.range,
			...(sqliteRange === undefined ? {} : { sqliteRange }),
			label: requirement.label,
			words,
		});
	}

	if (!isRecord(parsed.skills)) fail(file, "skills must be an object");
	const known = new Set(requirements.map((requirement) => requirement.id));
	const skills: SkillSpec[] = [];
	for (const [name, raw] of Object.entries(parsed.skills)) {
		if (!SKILL_NAME.test(name) || name.length > 64) fail(file, `skill name ${name} is invalid`);
		if (!isRecord(raw)) fail(file, `skill ${name} must be an object`);
		const skill = raw as RawSkill;
		if (typeof skill.title !== "string" || skill.title === "") {
			fail(file, `skill ${name} title must be a non-empty string`);
		}
		const requires = stringList(skill.requires, file, `skill ${name} requires`);
		if (!Array.isArray(skill.requiresAny)) fail(file, `skill ${name} requiresAny must be an array`);
		const requiresAny = skill.requiresAny.map((group, index) =>
			stringList(group, file, `skill ${name} requiresAny[${index}]`),
		);
		for (const id of [...requires, ...requiresAny.flat()]) {
			if (!known.has(id)) fail(file, `skill ${name} references unknown requirement ${id}`);
		}
		skills.push({ name, title: skill.title, requires, requiresAny });
	}

	if (!isRecord(parsed.components) || Object.keys(parsed.components).length !== 0) {
		fail(file, "components must be an empty object");
	}

	return { bundle, requirements, skills, components: {} };
}

export function skillDirectories(srcDir: string): string[] {
	return readdirSync(srcDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
}

/** Structural manifest rules. The canonical skill names, in order, apply to `skills/src`. */
export function validateManifest(
	manifest: Manifest,
	srcDir: string,
	file: string,
	canonical: boolean,
): void {
	const names = manifest.skills.map((skill) => skill.name);
	if (new Set(names).size !== names.length) fail(file, "skill names must be unique");
	const directories = skillDirectories(srcDir);
	const listed = [...names].sort();
	if (listed.join("\0") !== directories.join("\0")) {
		fail(file, `skill keys must equal the directories under ${srcDir}`);
	}
	if (canonical && names.join("\0") !== CANONICAL_SKILLS.join("\0")) {
		fail(file, "skills must be the canonical skills in order");
	}
}

export function requirementById(manifest: Manifest): ReadonlyMap<string, Requirement> {
	return new Map(manifest.requirements.map((requirement) => [requirement.id, requirement]));
}

export function repoOwner(repository: string): string {
	return repository.replace(/^https:\/\/github\.com\//, "");
}
