import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { P1_SCALAR_PROFILE } from "@rolebook/scalars-p1";
import * as publicApi from "../src/index.js";
import { checkPath, cleanup, envelope, send, setup } from "./helpers.js";

afterEach(cleanup);

const ROOT = join(import.meta.dir, "..");
const SOURCE = join(ROOT, "src");

function sources(): { name: string; text: string }[] {
	return readdirSync(SOURCE)
		.filter((name) => name.endsWith(".ts"))
		.map((name) => ({ name, text: readFileSync(join(SOURCE, name), "utf8") }));
}

describe("S12 separation from Option A, Sharing, PR170 and Core internals", () => {
	test("the source imports only Core's public entry, the P1 package, node:crypto and itself", () => {
		const allowed = new Set(["@rolebook/core", "@rolebook/scalars-p1", "node:crypto"]);
		for (const { name, text } of sources())
			for (const match of text.matchAll(/from\s+"([^"]+)"/g)) {
				const specifier = match[1] as string;
				if (specifier.startsWith("./")) continue;
				expect([name, allowed.has(specifier)]).toEqual([name, true]);
			}
	});

	test("the manifest depends on nothing else and is a publishable library", () => {
		const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
			name: string;
			private?: boolean;
			dependencies: Record<string, string>;
			peerDependencies: Record<string, string>;
			publishConfig: {
				access: string;
				provenance: boolean;
				peerDependencies?: Record<string, string>;
			};
			license: string;
		};
		expect(manifest["name"]).toBe("@rolebook/decision-service");
		expect(manifest["private"]).toBeUndefined();
		expect(manifest["dependencies"]).toEqual({ "@rolebook/scalars-p1": "workspace:*" });
		expect(manifest.peerDependencies).toEqual({
			"@rolebook/core": "^4.0.0",
		});
		expect(manifest.publishConfig).toEqual({ access: "public", provenance: true });
		expect(manifest["license"]).toBe("Apache-2.0");
	});

	test("the public runtime surface is createDecisionService only", () => {
		expect(Object.keys(publicApi)).toEqual(["createDecisionService"]);
	});

	test("the service never names Option A, Sharing HTTP, recursive or listing designs", () => {
		for (const { text } of sources()) {
			expect(text).not.toContain("decision-contract");
			expect(text).not.toContain("@rolebook/sharing");
			expect(text).not.toContain("@rolebook/http");
			expect(text).not.toContain("listObjects");
		}
		expect(P1_SCALAR_PROFILE).toBe("rolebook/scalars-p1/v1");
		expect(P1_SCALAR_PROFILE).not.toBe("rolebook/decision-contract/v1");
	});

	test("Core is the only evaluator: the service calls createAuthorizer and no evaluator of its own", () => {
		const text = sources()
			.map((source) => source.text)
			.join("\n");
		expect(text).toContain("createAuthorizer");
		expect(text).not.toMatch(/\bexplain\(/);
		expect(text).not.toMatch(/\bprepareAssignments\b/);
	});

	test("a request cannot widen the semantic profile", async () => {
		const harness = setup();
		const { status, body } = await send(harness, checkPath(), {
			...envelope(),
			semanticProfile: "rolebook/core-v4+recursive",
		});
		expect([status, body["error"]]).toEqual([400, "unsupported_profile"]);
	});
});
