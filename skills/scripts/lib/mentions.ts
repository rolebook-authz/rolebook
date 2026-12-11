import { resolve } from "node:path";
import { mentionNames, readPublicNames } from "./exports.js";
import {
	BuildFailure,
	type Manifest,
	PACKAGE_DIRS,
	REPO_ROOT,
	type Requirement,
	SKILLS_ROOT,
} from "./manifest.js";
import {
	gateMarkdown,
	REQUIREMENTS_MARKER,
	resolvedSet,
	type Segment,
	type WrittenFile,
	withoutFences,
} from "./markdown.js";

export interface ExportIndex {
	/** Requirement id to the public names, at least 6 characters, that it contributes. */
	readonly byRequirement: ReadonlyMap<string, ReadonlySet<string>>;
	/** Exported name to the requirement ids that export it. */
	readonly byName: ReadonlyMap<string, readonly string[]>;
}

export function workspaceExportIndex(requirements: readonly Requirement[]): ExportIndex {
	const byRequirement = new Map<string, ReadonlySet<string>>();
	const byName = new Map<string, string[]>();
	for (const requirement of requirements) {
		const relative = PACKAGE_DIRS[requirement.package];
		if (!relative) continue;
		const names = mentionNames(readPublicNames(resolve(SKILLS_ROOT, relative)));
		byRequirement.set(requirement.id, names);
		for (const name of names) {
			const owners = byName.get(name) ?? [];
			owners.push(requirement.id);
			byName.set(name, owners);
		}
	}
	return { byRequirement, byName };
}

export function indexFromPackages(
	requirements: readonly Requirement[],
	packageRoots: ReadonlyMap<string, string>,
): ExportIndex {
	const byRequirement = new Map<string, ReadonlySet<string>>();
	const byName = new Map<string, string[]>();
	for (const requirement of requirements) {
		const root = packageRoots.get(requirement.package);
		if (!root) continue;
		const names = mentionNames(readPublicNames(root));
		byRequirement.set(requirement.id, names);
		for (const name of names) {
			const owners = byName.get(name) ?? [];
			owners.push(requirement.id);
			byName.set(name, owners);
		}
	}
	return { byRequirement, byName };
}

interface Hit {
	readonly ids: readonly string[];
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function occupied(
	spans: readonly { start: number; end: number }[],
	start: number,
	end: number,
): boolean {
	return spans.some((span) => start < span.end && end > span.start);
}

export function mentionHits(
	text: string,
	requirements: readonly Requirement[],
	index: ExportIndex,
): Hit[] {
	const hits: Hit[] = [];
	const spans: { start: number; end: number }[] = [];
	const packages = [...requirements].sort(
		(left, right) => right.package.length - left.package.length,
	);
	for (const requirement of packages) {
		const pattern = new RegExp(`${escapeRegExp(requirement.package)}(?![\\w-])`, "g");
		for (const match of text.matchAll(pattern)) {
			const start = match.index ?? 0;
			const end = start + match[0].length;
			if (occupied(spans, start, end)) continue;
			spans.push({ start, end });
			hits.push({ ids: [requirement.id], start, end, text: match[0] });
		}
	}
	const words = requirements.flatMap((requirement) =>
		requirement.words.map((word) => ({ requirement, word })),
	);
	words.sort((left, right) => right.word.length - left.word.length);
	for (const { requirement, word } of words) {
		const pattern = new RegExp(`(?<![\\w])${escapeRegExp(word)}(?![\\w])`, "g");
		for (const match of text.matchAll(pattern)) {
			const start = match.index ?? 0;
			const end = start + match[0].length;
			if (occupied(spans, start, end)) continue;
			spans.push({ start, end });
			hits.push({ ids: [requirement.id], start, end, text: match[0] });
		}
	}
	for (const [name, ids] of index.byName) {
		// The plugin factory shares its name with the unscoped package, skill slugs and domain.
		// Only a call names the factory unambiguously in prose.
		const pattern =
			name === "rolebook"
				? /(?<![\w$])rolebook(?=\s*\()/g
				: new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, "g");
		for (const match of text.matchAll(pattern)) {
			const start = match.index ?? 0;
			const end = start + match[0].length;
			if (occupied(spans, start, end)) continue;
			spans.push({ start, end });
			hits.push({ ids, start, end, text: match[0] });
		}
	}
	return hits;
}

function beforeSpan(text: string): { start: number; end: number } | undefined {
	const start = text.indexOf("## Before you start");
	if (start === -1) return undefined;
	const next = text.indexOf("\n## ", start + 1);
	return { start, end: next === -1 ? text.length : next };
}

export function uncoveredMentions(
	segments: readonly Segment[],
	requires: readonly string[],
	resolved: readonly string[],
	requirements: readonly Requirement[],
	index: ExportIndex,
): { text: string; ids: readonly string[] }[] {
	const required = new Set(requires);
	const resolvedSet = new Set(resolved);
	const uncovered: { text: string; ids: readonly string[] }[] = [];
	for (const segment of segments) {
		const span = beforeSpan(segment.text);
		for (const hit of mentionHits(segment.text, requirements, index)) {
			const inBefore = span !== undefined && hit.start >= span.start && hit.end <= span.end;
			const covered = new Set<string>([...required, ...segment.ids]);
			if (inBefore) for (const id of resolvedSet) covered.add(id);
			if (!hit.ids.some((id) => covered.has(id))) uncovered.push({ text: hit.text, ids: hit.ids });
		}
	}
	return uncovered;
}

export function assertMentions(
	file: string,
	segments: readonly Segment[],
	requires: readonly string[],
	resolved: readonly string[],
	requirements: readonly Requirement[],
	index: ExportIndex,
): void {
	const uncovered = uncoveredMentions(segments, requires, resolved, requirements, index);
	if (uncovered.length === 0) return;
	const sample = uncovered
		.slice(0, 8)
		.map((hit) => hit.text)
		.join(", ");
	throw new BuildFailure(file, `uncovered mention: ${sample}`);
}

export function sourceSegments(text: string, file: string, known: ReadonlySet<string>): Segment[] {
	if (text.includes(REQUIREMENTS_MARKER) && !file.endsWith("/SKILL.md")) {
		throw new BuildFailure(file, "the requirements marker is only allowed in SKILL.md");
	}
	return gateMarkdownKeep(text, file, known);
}

function gateMarkdownKeep(text: string, file: string, known: ReadonlySet<string>): Segment[] {
	return gateMarkdown(text, file, () => true, known);
}

export interface ApiCall {
	readonly name: string;
	readonly dotted: boolean;
}

export interface MethodRule {
	readonly name: string;
	readonly typeName: string;
	readonly package: string;
	readonly from: string;
	readonly typeImports: readonly string[];
	readonly valueImports: readonly string[];
}

const ROLEBOOK = "@rolebook/core";
const SHARING = "@rolebook/sharing";
const POSTGRES = "@rolebook/sharing-postgres";
const SQLITE = "@rolebook/sharing-sqlite";
const TEAMS = "@rolebook/teams";

const sharingImports = ["TenantSharing", "SharingResourceConfigurations"] as const;

function sharing(name: string): MethodRule {
	return {
		name,
		typeName: "TenantSharing<SharingResourceConfigurations>",
		package: SHARING,
		from: SHARING,
		typeImports: sharingImports,
		valueImports: [],
	};
}

function adapter(name: string, packageName: string, typeName: string): MethodRule {
	return {
		name,
		typeName,
		package: packageName,
		from: packageName,
		typeImports: [typeName],
		valueImports: [],
	};
}

function sharingType(name: string, typeName: string, typeImports: readonly string[]): MethodRule {
	return { name, typeName, package: SHARING, from: SHARING, typeImports, valueImports: [] };
}

const versioned = (name: string) =>
	sharingType(name, "VersionedResourceSharing<SharingResourceConfigurations>", [
		"VersionedResourceSharing",
		"SharingResourceConfigurations",
	]);
const policyAdministration = (name: string) =>
	sharingType(name, "PolicyAdministration", ["PolicyAdministration"]);
const customRoleAdministration = (name: string) =>
	sharingType(name, "CustomRoleAdministration", ["CustomRoleAdministration"]);

const ADAPTER_METHODS = [
	"initializeResource",
	"initializeResourceInTransaction",
	"withLifecycleTransaction",
	"resourceDeletedInTransaction",
	"resourceMovedInTransaction",
	"pruneSettledRecords",
] as const;

export const METHOD_RULES: readonly MethodRule[] = [
	{
		name: "bind",
		typeName: "Authorizer",
		package: ROLEBOOK,
		from: ROLEBOOK,
		typeImports: ["Authorizer"],
		valueImports: [],
	},
	{
		name: "check",
		typeName: "BoundAuthorizer",
		package: ROLEBOOK,
		from: ROLEBOOK,
		typeImports: ["BoundAuthorizer"],
		valueImports: [],
	},
	{
		name: "enforce",
		typeName: "BoundAuthorizer",
		package: ROLEBOOK,
		from: ROLEBOOK,
		typeImports: ["BoundAuthorizer"],
		valueImports: [],
	},
	{
		name: "explain",
		typeName: "BoundAuthorizer",
		package: ROLEBOOK,
		from: ROLEBOOK,
		typeImports: ["BoundAuthorizer"],
		valueImports: [],
	},
	{
		name: "requirePermission",
		typeName: "ReturnType<typeof createRolebookMiddleware>",
		package: ROLEBOOK,
		from: "@rolebook/core/middleware/hono",
		typeImports: [],
		valueImports: ["createRolebookMiddleware"],
	},
	{
		name: "onError",
		typeName: "ReturnType<typeof createRolebookMiddleware>",
		package: ROLEBOOK,
		from: "@rolebook/core/middleware/hono",
		typeImports: [],
		valueImports: ["createRolebookMiddleware"],
	},
	{
		name: "forTenant",
		typeName: "ResourceSharing<SharingResourceConfigurations>",
		package: SHARING,
		from: SHARING,
		typeImports: ["ResourceSharing", "SharingResourceConfigurations"],
		valueImports: [],
	},
	sharing("authorize"),
	sharing("execute"),
	sharing("listAccessible"),
	sharing("describeAccess"),
	sharing("permissions"),
	sharing("auditHistory"),
	versioned("current"),
	versioned("refresh"),
	policyAdministration("saveDraft"),
	policyAdministration("diff"),
	policyAdministration("previewImpact"),
	policyAdministration("previewCustomRoles"),
	policyAdministration("publish"),
	customRoleAdministration("define"),
	customRoleAdministration("remove"),
	customRoleAdministration("list"),
	sharingType("pruneSettledRecords", "SettledRecordPruner", ["SettledRecordPruner"]),
	...ADAPTER_METHODS.map((name) => adapter(name, POSTGRES, "PostgresSharingAdapter")),
	...ADAPTER_METHODS.map((name) => adapter(name, SQLITE, "SqliteSharingAdapter")),
	{
		name: "teamsOf",
		typeName: "TeamDirectory",
		package: TEAMS,
		from: TEAMS,
		typeImports: ["TeamDirectory"],
		valueImports: [],
	},
];

const CALL = /(?<![\w$])((?:[\w$]+\.)*)([\w$]+)\(\)/g;

export function callsInProse(prose: string): ApiCall[] {
	const calls: ApiCall[] = [];
	for (const span of prose.matchAll(/`([^`\n]*)`/g)) {
		const code = span[1] ?? "";
		for (const match of code.matchAll(CALL)) {
			const prefix = match[1] ?? "";
			const name = match[2];
			if (!name) continue;
			calls.push({ name, dotted: prefix.length > 0 });
		}
	}
	return calls;
}

function coversPackage(
	covered: ReadonlySet<string>,
	packageName: string,
	requirements: readonly Requirement[],
): boolean {
	return requirements.some(
		(requirement) => covered.has(requirement.id) && requirement.package === packageName,
	);
}

function proseRegions(
	prose: string,
	requires: readonly string[],
	ids: readonly string[],
	resolved: readonly string[],
): { text: string; covered: Set<string> }[] {
	const base = new Set<string>([...requires, ...ids]);
	const start = prose.indexOf("## Before you start");
	if (start === -1) return [{ text: prose, covered: base }];
	const next = prose.indexOf("\n## ", start + 1);
	const end = next === -1 ? prose.length : next;
	const before = new Set<string>([...base, ...resolved]);
	return [
		{ text: prose.slice(0, start), covered: base },
		{ text: prose.slice(start, end), covered: before },
		{ text: prose.slice(end), covered: base },
	];
}

export interface ApiCheck {
	readonly rules: readonly MethodRule[];
	readonly source: string;
}

/**
 * Every `` `name()` `` in prose is a public export of a covered package or a method in the table.
 * Dotted calls must be methods. The returned source type-checks those methods.
 */
export function apiCheckFor(
	segments: readonly { readonly text: string; readonly ids: readonly string[] }[],
	requires: readonly string[],
	resolved: readonly string[],
	requirements: readonly Requirement[],
	publicNames: ReadonlyMap<string, ReadonlySet<string>>,
	file: string,
): ApiCheck {
	const chosen = new Map<string, MethodRule>();
	for (const segment of segments) {
		const prose = withoutFences(segment.text);
		const regions = proseRegions(prose, requires, segment.ids, resolved);
		for (const region of regions) {
			const covered = region.covered;
			for (const call of callsInProse(region.text)) {
				const rules = METHOD_RULES.filter((rule) => rule.name === call.name);
				const applicable = rules.filter((rule) =>
					coversPackage(covered, rule.package, requirements),
				);
				const exported = [...publicNames.entries()].some(
					([id, names]) => covered.has(id) && names.has(call.name),
				);
				if (call.dotted) {
					if (applicable.length === 0) {
						throw new BuildFailure(file, `method ${call.name}() is not allowed in this section`);
					}
					for (const rule of applicable)
						chosen.set(`${rule.package}:${rule.name}:${rule.typeName}`, rule);
					continue;
				}
				if (!exported && applicable.length === 0) {
					throw new BuildFailure(file, `unknown API ${call.name}()`);
				}
				for (const rule of applicable)
					chosen.set(`${rule.package}:${rule.name}:${rule.typeName}`, rule);
			}
		}
	}
	return { rules: [...chosen.values()], source: renderApiCheck([...chosen.values()]) };
}

export function renderApiCheck(rules: readonly MethodRule[]): string {
	if (rules.length === 0) return "export {};\n";
	const groups = new Map<string, { types: Set<string>; values: Set<string> }>();
	for (const rule of rules) {
		const group = groups.get(rule.from) ?? { types: new Set<string>(), values: new Set<string>() };
		for (const name of rule.typeImports) group.types.add(name);
		for (const name of rule.valueImports) group.values.add(name);
		groups.set(rule.from, group);
	}
	const imports: string[] = [];
	for (const [from, group] of groups) {
		if (group.types.size > 0) {
			imports.push(
				`import type { ${[...group.types].sort().join(", ")} } from ${JSON.stringify(from)};`,
			);
		}
		if (group.values.size > 0) {
			imports.push(
				`import { ${[...group.values].sort().join(", ")} } from ${JSON.stringify(from)};`,
			);
		}
	}
	const lines = rules.map((rule, index) => `type _${index} = ${rule.typeName}["${rule.name}"];`);
	return `${imports.join("\n")}\n\n${lines.join("\n")}\n`;
}

/** TypeScript assertions for every allowed method call in the shipped prose. */
export function collectMethodAssertions(
	files: readonly WrittenFile[],
	manifest: Manifest,
	requirements: readonly Requirement[],
	publicNames: ReadonlyMap<string, ReadonlySet<string>>,
): string {
	const chosen = new Map<string, MethodRule>();
	const resolvedCache = new Map<string, readonly string[]>();
	const resolvedIds = (name: string, requires: readonly string[]): readonly string[] => {
		const cached = resolvedCache.get(name);
		if (cached) return cached;
		const kept: string[] = [];
		for (const item of files) {
			if (!item.path.startsWith(`skills/${name}/`) || item.path.endsWith("/security-rules.md")) {
				continue;
			}
			for (const segment of item.segments) kept.push(...segment.ids);
		}
		const ids = resolvedSet(manifest, requires, kept);
		resolvedCache.set(name, ids);
		return ids;
	};
	for (const file of files) {
		if (!file.path.endsWith(".md") || !file.path.startsWith("skills/")) continue;
		const skillName = /^skills\/([^/]+)\//.exec(file.path)?.[1];
		const skill = manifest.skills.find((item) => item.name === skillName);
		if (!skill) continue;
		const check = apiCheckFor(
			file.segments,
			skill.requires,
			resolvedIds(skill.name, skill.requires),
			requirements,
			publicNames,
			file.path,
		);
		for (const rule of check.rules) {
			chosen.set(`${rule.package}:${rule.name}:${rule.typeName}`, rule);
		}
	}
	return renderApiCheck([...chosen.values()]);
}

export function apiCheckCompilerOptions(): Record<string, unknown> {
	return {
		target: "ESNext",
		module: "ESNext",
		moduleResolution: "bundler",
		noEmit: true,
		strict: true,
		exactOptionalPropertyTypes: true,
		noUncheckedIndexedAccess: true,
		noUnusedLocals: false,
		noUnusedParameters: false,
		skipLibCheck: true,
		types: ["bun-types"],
	};
}

/**
 * `apiCheckCompilerOptions` for a check project compiled inside this repository. Bun installs
 * `@rolebook/core` as a copy taken before the root build, so map it and its subpath export to the root
 * build, as `paths` does in tsconfig.snippets.json. A release check of installed packages keeps
 * `apiCheckCompilerOptions` and resolves what was installed.
 */
export function workspaceApiCheckCompilerOptions(): Record<string, unknown> {
	return {
		...apiCheckCompilerOptions(),
		paths: {
			"@rolebook/core": [resolve(REPO_ROOT, "dist/index")],
			"@rolebook/core/middleware/hono": [resolve(REPO_ROOT, "dist/middleware/hono")],
		},
	};
}
