import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const directory = join(import.meta.dir, "../.github/ISSUE_TEMPLATE");

type Form = {
	name?: string;
	description?: string;
	body?: Array<{
		type?: string;
		id?: string;
		attributes?: { options?: Array<{ required?: boolean }> };
		validations?: { required?: boolean };
	}>;
};

function load(name: string): Form {
	return Bun.YAML.parse(readFileSync(join(directory, name), "utf8")) as Form;
}

function ids(form: Form): string[] {
	return (form.body ?? []).flatMap((item) => (item.id ? [item.id] : []));
}

describe("GitHub issue forms", () => {
	test("config disables blank issues and points at private security advisories and Discussions", () => {
		const config = Bun.YAML.parse(readFileSync(join(directory, "config.yml"), "utf8")) as {
			blank_issues_enabled?: boolean;
			contact_links?: Array<{ name?: string; url?: string; about?: string }>;
		};
		expect(config.blank_issues_enabled).toBe(false);
		expect(config.contact_links).toEqual([
			expect.objectContaining({
				name: "Report a security vulnerability",
				url: "https://github.com/rolebook-authz/rolebook/security/advisories/new",
			}),
			expect.objectContaining({
				name: "Questions and usage help",
				url: "https://github.com/rolebook-authz/rolebook/discussions",
			}),
		]);
		expect(config.contact_links?.[0]?.about).toContain("private vulnerability-reporting");
	});

	test("bug report requires a reproduction and a safety acknowledgement", () => {
		const form = load("bug_report.yml");
		expect(form.body?.[0]?.type).toBe("markdown");
		expect(JSON.stringify(form.body?.[0])).toContain("security/advisories/new");
		expect(ids(form)).toEqual([
			"package_versions",
			"runtime",
			"reproduction",
			"expected",
			"actual",
			"extra_context",
			"safety_ack",
		]);
		const required = new Set(
			(form.body ?? [])
				.filter((item) => item.validations?.required === true || item.id === "safety_ack")
				.map((item) => item.id),
		);
		expect([...required]).toEqual([
			"package_versions",
			"runtime",
			"reproduction",
			"expected",
			"actual",
			"safety_ack",
		]);
		const safety = form.body?.find((item) => item.id === "safety_ack");
		expect(safety?.type).toBe("checkboxes");
		expect(safety?.attributes?.options?.[0]?.required).toBe(true);
		const extra = form.body?.find((item) => item.id === "extra_context");
		expect(extra?.validations?.required).toBe(false);
	});

	test("feature request does not ask for an implementation", () => {
		const form = load("feature_request.yml");
		expect(ids(form)).toEqual(["problem", "desired_behavior", "alternatives", "context"]);
		const text = JSON.stringify(form);
		expect(text).toContain("A proposed implementation is not required");
		expect(text).not.toContain("proposed implementation is required");
		for (const id of ["problem", "desired_behavior"]) {
			const field = form.body?.find((item) => item.id === id);
			expect(field?.validations?.required).toBe(true);
		}
		for (const id of ["alternatives", "context"]) {
			const field = form.body?.find((item) => item.id === id);
			expect(field?.validations?.required).toBe(false);
		}
	});

	test("templates match the GitHub issue form schema", () => {
		const formTypes = new Set(["markdown", "textarea", "input", "dropdown", "checkboxes"]);
		const problems: string[] = [];
		const config = Bun.YAML.parse(readFileSync(join(directory, "config.yml"), "utf8")) as {
			blank_issues_enabled?: boolean;
			contact_links?: Array<Record<string, unknown>>;
		};
		if (typeof config.blank_issues_enabled !== "boolean") {
			problems.push("config.blank_issues_enabled must be a boolean");
		}
		for (const [index, link] of (config.contact_links ?? []).entries()) {
			for (const key of ["name", "url", "about"]) {
				if (typeof link[key] !== "string" || link[key] === "") {
					problems.push(`contact_links[${index}].${key} must be a non-empty string`);
				}
			}
		}
		for (const file of ["bug_report.yml", "feature_request.yml"]) {
			const form = load(file) as Form & { labels?: unknown; body?: Array<Record<string, unknown>> };
			if (typeof form.name !== "string" || form.name === "") problems.push(`${file} name`);
			if (typeof form.description !== "string" || form.description === "") {
				problems.push(`${file} description`);
			}
			if (!Array.isArray(form.body) || form.body.length === 0) problems.push(`${file} body`);
			if (form.labels !== undefined) problems.push(`${file} must not set labels`);
			for (const [index, item] of (form.body ?? []).entries()) {
				const type = item.type;
				if (typeof type !== "string" || !formTypes.has(type)) {
					problems.push(`${file} body[${index}] type`);
					continue;
				}
				const attributes = item.attributes as Record<string, unknown> | undefined;
				if (type !== "markdown" && typeof item.id !== "string") {
					problems.push(`${file} body[${index}] id`);
				}
				if (type === "markdown" && typeof attributes?.value !== "string") {
					problems.push(`${file} body[${index}] markdown value`);
				}
				if (type !== "markdown" && typeof attributes?.label !== "string") {
					problems.push(`${file} body[${index}] label`);
				}
				if (type === "checkboxes") {
					const options = attributes?.options;
					if (!Array.isArray(options) || options.length === 0) {
						problems.push(`${file} body[${index}] options`);
					}
				}
				if (item.validations !== undefined && typeof item.validations.required !== "boolean") {
					problems.push(`${file} body[${index}] validations.required`);
				}
			}
		}
		expect(problems).toEqual([]);
	});

	test("field ids are unique across each form", () => {
		const files = readdirSync(directory).filter(
			(name) => name.endsWith(".yml") && name !== "config.yml",
		);
		expect(files.sort()).toEqual(["bug_report.yml", "feature_request.yml"]);
		for (const file of files) {
			const found = ids(load(file));
			expect(new Set(found).size).toBe(found.length);
		}
	});
});
