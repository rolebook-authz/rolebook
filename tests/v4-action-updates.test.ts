import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const workflows = join(root, ".github/workflows");

const expectedTags: Record<string, string> = {
	"actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1": "v7.0.1",
	"actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3": "v9.0.0",
	"oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6": "v2.2.0",
};

describe("grouped Action SHA updates", () => {
	test("Dependabot updates Actions, Docker, and SDK ecosystems monthly with a cooldown", () => {
		const config = Bun.YAML.parse(readFileSync(join(root, ".github/dependabot.yml"), "utf8")) as {
			version?: number;
			updates?: Array<{
				"package-ecosystem"?: string;
				directory?: string;
				schedule?: { interval?: string };
				cooldown?: { "default-days"?: number };
				"open-pull-requests-limit"?: number;
				groups?: Record<string, { patterns?: string[] }>;
			}>;
		};
		expect(config.version).toBe(2);
		expect(config.updates?.map((u) => u["package-ecosystem"])).toEqual([
			"github-actions",
			"docker",
			"pip",
			"gomod",
			"cargo",
		]);
		for (const update of config.updates ?? []) {
			expect(update.schedule?.interval).toBe("monthly");
			expect(update.cooldown?.["default-days"]).toBeGreaterThanOrEqual(7);
			expect(update["open-pull-requests-limit"]).toBe(1);
		}
		const actions = config.updates?.[0];
		expect(actions?.directory).toBe("/");
		expect(actions?.groups?.["github-actions"]?.patterns).toEqual(["*"]);
	});

	test("every third-party action pin is a full SHA with its verified release tag", () => {
		const uses: string[] = [];
		for (const file of readdirSync(workflows)) {
			if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
			for (const line of readFileSync(join(workflows, file), "utf8").split("\n")) {
				const match = /uses:\s*(\S+)/.exec(line);
				if (match?.[1]) uses.push(line.trim());
			}
		}
		expect(uses.length).toBeGreaterThan(0);
		const seen = new Set<string>();
		for (const line of uses) {
			const ref = /uses:\s*(\S+)/.exec(line)?.[1] ?? "";
			if (ref.startsWith("./") || ref.startsWith("rolebook-authz/rolebook/")) continue;
			const [action, sha] = ref.split("@");
			expect(sha, line).toMatch(/^[0-9a-f]{40}$/);
			const pin = `${action}@${sha}`;
			const known = expectedTags[pin];
			if (known) {
				expect(line, line).toContain(`# ${known}`);
				seen.add(pin);
				continue;
			}
			expect(line, line).toMatch(/# v\S+/);
		}
		for (const pin of Object.keys(expectedTags)) expect(seen, pin).toContain(pin);
	});
});
