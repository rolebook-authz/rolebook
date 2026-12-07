import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as admin from "../src/admin.js";
import * as core from "../src/core.js";
import * as entry from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(packageDir, "../..");
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
	exports: Record<string, { types: string; import: string }>;
	dependencies?: Record<string, string>;
	peerDependencies: Record<string, string>;
	devDependencies: Record<string, string>;
	scripts: Record<string, string>;
	files: string[];
};

const CORE_EXPORTS = [
	"createBrowserIntentStore",
	"createIntentRegistry",
	"createMemoryIntentStore",
	"createSharingAccessStore",
	"createSharingMutationRunner",
	"createWebStorageIntentStore",
	"describeOutcome",
	"projectCommand",
	"retryBlock",
	"SharingCommandError",
	"SharingKitUnavailableError",
];
const REACT_EXPORTS = [
	"AuditLog",
	"ConfirmDialog",
	"IntentPanel",
	"InviteMember",
	"MembersList",
	"OwnershipTransfer",
	"SharingProvider",
	"useSharingAccess",
	"useSharingMutations",
	"useAuditLog",
];

const ADMIN_EXPORTS = [
	"AccessExplainer",
	"ApprovalInbox",
	"CustomRoleEditor",
	"DEFAULT_ADMIN_MESSAGES",
	"PersonAccessView",
];

describe("public surface", () => {
	test("the core entry exports the headless contract and nothing from React", () => {
		for (const name of CORE_EXPORTS)
			expect(typeof (core as Record<string, unknown>)[name]).not.toBe("undefined");
		for (const name of REACT_EXPORTS) expect(name in core).toBe(false);
	});
	test("the admin entry exports exactly its components and messages", () => {
		expect(Object.keys(admin).sort()).toEqual([...ADMIN_EXPORTS].sort());
		for (const name of [...CORE_EXPORTS, ...REACT_EXPORTS]) expect(name in admin).toBe(false);
		for (const name of ADMIN_EXPORTS) {
			expect(name in core).toBe(false);
			expect(name in entry).toBe(false);
		}
	});
	test("the root entry re-exports core and adds the React bindings", () => {
		for (const name of [...CORE_EXPORTS, ...REACT_EXPORTS]) {
			expect(typeof (entry as Record<string, unknown>)[name]).not.toBe("undefined");
		}
	});
});

describe("manifest", () => {
	test("React is a peer only; no runtime dependency at all", () => {
		expect(manifest.dependencies).toBeUndefined();
		expect(Object.keys(manifest.peerDependencies).sort()).toEqual([
			"@rolebook/client",
			"@rolebook/sharing",
			"react",
		]);
		expect(manifest.devDependencies.react).toBeDefined();
		expect(manifest.files).toContain("dist");
	});
	test("React stays out of core's and every other workspace's production graph", () => {
		const root = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as Record<
			string,
			unknown
		>;
		for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
			expect(Object.keys((root[field] ?? {}) as object)).not.toContain("react");
		}
		for (const name of ["sharing", "http", "client", "server"]) {
			const other = JSON.parse(
				readFileSync(join(repoRoot, "packages", name, "package.json"), "utf8"),
			) as Record<string, Record<string, string> | undefined>;
			expect(Object.keys(other.dependencies ?? {})).not.toContain("react");
			expect(Object.keys(other.peerDependencies ?? {})).not.toContain("react");
		}
	});
	test("the axe gate is a pinned dev-only dependency that the browser suite runs", async () => {
		expect(manifest.devDependencies["@axe-core/playwright"]).toMatch(/^\d+\.\d+\.\d+$/);
		expect(Object.keys(manifest.peerDependencies)).not.toContain("@axe-core/playwright");
		// The PR browser step runs `test:e2e`, whose config matches every `*.spec.ts` in e2e/.
		expect(manifest.scripts["test:e2e"]).toBe("playwright test -c e2e/playwright.config.ts");
		expect(await Bun.file(join(packageDir, "e2e/axe.spec.ts")).exists()).toBe(true);
		const ci = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
		expect(ci).toMatch(/working-directory: packages\/react\n\s+run: bun run test:e2e\n/);
	});
});

describe("built package", () => {
	let outDir: string;
	beforeAll(() => {
		outDir = mkdtempSync(join(tmpdir(), "rolebook-react-dist-"));
		const tsc = Bun.spawnSync(
			[join(repoRoot, "node_modules/.bin/tsc"), "-p", "tsconfig.json", "--outDir", outDir],
			{
				cwd: packageDir,
			},
		);
		if (tsc.exitCode !== 0) throw new Error(tsc.stdout.toString() + tsc.stderr.toString());
		return () => rmSync(outDir, { recursive: true, force: true });
	}, 60_000);

	test("every export target is emitted", async () => {
		for (const target of Object.values(manifest.exports)) {
			for (const file of [target.types, target.import]) {
				expect(await Bun.file(join(outDir, file.replace("./dist/", ""))).exists()).toBe(true);
			}
		}
	});

	test("no built file loads sharing, server, http or node at runtime; core never loads React", async () => {
		const files = await Array.fromAsync(new Bun.Glob("**/*.js").scan({ cwd: outDir }));
		expect(files.length).toBeGreaterThan(5);
		const importsOf = (source: string) =>
			[...source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((match) => match[1] as string);
		for (const file of files) {
			const imports = importsOf(await Bun.file(join(outDir, file)).text());
			for (const specifier of imports) {
				expect(specifier.startsWith("node:")).toBe(false);
				expect(specifier.startsWith("@rolebook/")).toBe(false);
				if (file === "core.js" || file.startsWith("core/"))
					expect(specifier.startsWith("react")).toBe(false);
			}
		}
	});

	test("the built entries load in a fresh process and bundle for the browser", async () => {
		const probe = `const core = await import(${JSON.stringify(join(outDir, "core.js"))});
const root = await import(${JSON.stringify(join(outDir, "index.js"))});
const admin = await import(${JSON.stringify(join(outDir, "admin.js"))});
console.log(JSON.stringify([typeof core.createIntentRegistry, typeof root.SharingProvider, "SharingProvider" in core, typeof admin.ApprovalInbox, "SharingProvider" in admin]));`;
		const run = Bun.spawnSync([process.execPath, "-e", probe], { cwd: packageDir });
		expect(run.stderr.toString()).toBe("");
		expect(JSON.parse(run.stdout.toString())).toEqual([
			"function",
			"function",
			false,
			"function",
			false,
		]);

		const bundled = await Bun.build({
			entrypoints: [join(outDir, "index.js")],
			target: "browser",
			external: ["react", "react-dom", "react/jsx-runtime"],
		});
		expect(bundled.success).toBe(true);
		const text = await (bundled.outputs[0] as Blob).text();
		expect(text.includes('"node:')).toBe(false);
		expect(text.includes("@rolebook/sharing")).toBe(false);

		// The admin entry carries neither Sharing nor the fetch client: transports are injected.
		const adminBundle = await Bun.build({
			entrypoints: [join(outDir, "admin.js")],
			target: "browser",
			external: ["react", "react-dom", "react/jsx-runtime"],
		});
		expect(adminBundle.success).toBe(true);
		const adminText = await (adminBundle.outputs[0] as Blob).text();
		for (const needle of ['"node:', "@rolebook/sharing", "createSharingClient", "SharingProvider"])
			expect(adminText.includes(needle)).toBe(false);
	}, 60_000);
});
