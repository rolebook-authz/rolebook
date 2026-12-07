import { BuildFailure } from "./manifest.js";

export interface Frontmatter {
	readonly name: string;
	readonly description: string;
	readonly license?: string;
	readonly compatibility?: string;
	readonly body: string;
}

const PLUGINS_LINE = /^(\w[\w-]*):\s*(.+)$/;
const SKILL_NAME = /^rolebook-[a-z0-9]+(-[a-z0-9]+)*$/;
const ALLOWED_KEYS = new Set(["name", "description", "license", "compatibility"]);

export interface ParsedFrontmatterFields {
	readonly name: string;
	readonly description: string;
	readonly license?: string;
	readonly compatibility?: string;
}

/** The plugins CLI line parser: one pair of quotes is stripped, and nothing else. */
export function parsePluginsFrontmatter(block: string, file: string): ParsedFrontmatterFields {
	const entries = new Map<string, string>();
	for (const line of block.split("\n")) {
		if (line === "") continue;
		const match = PLUGINS_LINE.exec(line);
		const key = match?.[1];
		const raw = match?.[2];
		if (!key || !raw) throw new BuildFailure(file, `frontmatter line is not a single key: ${line}`);
		if (!ALLOWED_KEYS.has(key)) {
			throw new BuildFailure(file, `unknown frontmatter key: ${key}`);
		}
		if (entries.has(key)) {
			throw new BuildFailure(file, `duplicate frontmatter key: ${key}`);
		}
		let value = raw;
		const quoted =
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"));
		if (quoted && value.length >= 2) value = value.slice(1, -1);
		entries.set(key, value);
	}
	const name = entries.get("name");
	const description = entries.get("description");
	if (!name || description === undefined) {
		throw new BuildFailure(file, "frontmatter must contain name and description");
	}
	const license = entries.get("license");
	const compatibility = entries.get("compatibility");
	return {
		name,
		description,
		...(license !== undefined ? { license } : {}),
		...(compatibility !== undefined ? { compatibility } : {}),
	};
}

function yamlFields(block: string, file: string): ParsedFrontmatterFields {
	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(block);
	} catch (error) {
		throw new BuildFailure(
			file,
			error instanceof Error ? error.message : "YAML frontmatter did not parse",
		);
	}
	if (typeof parsed !== "object" || parsed === null) {
		throw new BuildFailure(file, "YAML frontmatter must be a map");
	}
	const record = parsed as Record<string, unknown>;
	if (typeof record.name !== "string" || typeof record.description !== "string") {
		throw new BuildFailure(file, "YAML frontmatter name and description must be strings");
	}
	for (const key of Object.keys(record)) {
		if (!ALLOWED_KEYS.has(key)) {
			throw new BuildFailure(file, `unknown YAML frontmatter key: ${key}`);
		}
	}
	if (record.license !== undefined && typeof record.license !== "string") {
		throw new BuildFailure(file, "YAML frontmatter license must be a string");
	}
	if (record.compatibility !== undefined && typeof record.compatibility !== "string") {
		throw new BuildFailure(file, "YAML frontmatter compatibility must be a string");
	}
	return {
		name: record.name,
		description: record.description,
		...(record.license !== undefined ? { license: record.license } : {}),
		...(record.compatibility !== undefined ? { compatibility: record.compatibility } : {}),
	};
}

/**
 * Frontmatter starts with `name` then `description`, with optional Agent Skills standard single-line
 * keys (`license`, `compatibility`). The plugins line parser and `Bun.YAML.parse` must agree.
 */
export function parseFrontmatter(text: string, file: string): Frontmatter {
	if (!text.startsWith("---\n")) throw new BuildFailure(file, "file must start with ---");
	const end = text.indexOf("\n---\n", 4);
	if (end === -1) throw new BuildFailure(file, "frontmatter must close with ---");
	const block = text.slice(4, end);
	const lines = block.split("\n");
	if (lines.length < 2 || lines.length > 4) {
		throw new BuildFailure(file, "frontmatter must have 2 to 4 single-line keys");
	}
	const nameLine = lines[0] ?? "";
	const descriptionLine = lines[1] ?? "";
	if (
		!nameLine.startsWith("name: ") ||
		nameLine.startsWith('name: "') ||
		nameLine.startsWith("name: '")
	) {
		throw new BuildFailure(file, "name must be an unquoted first key");
	}
	if (!descriptionLine.startsWith('description: "')) {
		throw new BuildFailure(file, "description must be a double-quoted second key");
	}
	for (const extra of lines.slice(2)) {
		if (extra.startsWith("license: ")) {
			if (extra.startsWith('license: "') || extra.startsWith("license: '")) {
				throw new BuildFailure(file, "license must be unquoted");
			}
			continue;
		}
		if (extra.startsWith('compatibility: "')) {
			continue;
		}
		throw new BuildFailure(file, `unexpected or improperly formatted frontmatter line: ${extra}`);
	}
	const plugins = parsePluginsFrontmatter(block, file);
	const yaml = yamlFields(block, file);
	if (
		plugins.name !== yaml.name ||
		plugins.description !== yaml.description ||
		plugins.license !== yaml.license ||
		plugins.compatibility !== yaml.compatibility
	) {
		throw new BuildFailure(file, "plugins parser and Bun.YAML.parse disagree");
	}
	if (!SKILL_NAME.test(plugins.name) || plugins.name.length > 64) {
		throw new BuildFailure(
			file,
			"name must match the skill name grammar and be at most 64 characters",
		);
	}
	const description = plugins.description;
	if (description.length < 1 || description.length > 1024) {
		throw new BuildFailure(file, "description must be 1-1024 characters");
	}
	if (/["\\\n\t<>]/.test(description)) {
		throw new BuildFailure(file, "description contains a forbidden character");
	}
	if (!description.includes("Use when")) {
		throw new BuildFailure(file, "description must contain Use when");
	}
	if (plugins.compatibility !== undefined) {
		if (plugins.compatibility.length < 1 || plugins.compatibility.length > 500) {
			throw new BuildFailure(file, "compatibility must be 1-500 characters");
		}
		if (/["\\\n\t<>]/.test(plugins.compatibility)) {
			throw new BuildFailure(file, "compatibility contains a forbidden character");
		}
	}
	return {
		name: plugins.name,
		description,
		...(plugins.license !== undefined ? { license: plugins.license } : {}),
		...(plugins.compatibility !== undefined ? { compatibility: plugins.compatibility } : {}),
		body: text.slice(end + "\n---\n".length),
	};
}
