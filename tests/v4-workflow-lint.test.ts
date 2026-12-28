import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
	actionlintPlatform,
	archiveFor,
	assertArchiveDigest,
	installActionlint,
	lintWorkflows,
	loadActionlintPin,
	sha256Hex,
	workflowFiles,
} from "../.github/scripts/workflow-lint";

function tarGzip(name: string, contents: string): Uint8Array {
	// A ustar header is enough for the checksum test; extraction is covered by the real release.
	const header = Buffer.alloc(512);
	header.write(name, 0, 100);
	header.write("0000777\0", 100, 8);
	header.write("0000000\0", 108, 8);
	header.write("0000000\0", 116, 8);
	header.write(contents.length.toString(8).padStart(11, "0"), 124, 12);
	header.write("00000000000\0", 136, 12);
	header.write("        ", 148, 8);
	header.write("0", 156, 1);
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
	const body = Buffer.concat([
		header,
		Buffer.from(contents),
		Buffer.alloc((512 - (contents.length % 512)) % 512),
		Buffer.alloc(1024),
	]);
	return gzipSync(body);
}

describe("pinned actionlint", () => {
	test("this machine has a pinned archive", () => {
		const pin = loadActionlintPin();
		expect(pin.version).toBe("1.7.12");
		expect(archiveFor(pin, actionlintPlatform()).sha256).toMatch(/^[a-f0-9]{64}$/);
	});

	test("a checksum mismatch fails before extraction", async () => {
		const pin = loadActionlintPin();
		const platformId = actionlintPlatform();
		const bytes = tarGzip("actionlint", "#!/bin/sh\necho ran\n");
		expect(() => assertArchiveDigest(bytes, "0".repeat(64), "fixture.tar.gz")).toThrow(
			/was not extracted/,
		);
		const cacheRoot = mkdtempSync(join(tmpdir(), "actionlint-mismatch-"));
		await expect(
			installActionlint({ pin, platformId, archiveBytes: bytes, cacheRoot }),
		).rejects.toThrow(/was not extracted/);
		expect(sha256Hex(bytes)).not.toBe(archiveFor(pin, platformId).sha256);
	});

	test("a replaced cached binary is extracted again from the verified archive", async () => {
		const bytes = tarGzip("actionlint", "original\n");
		const pin = {
			version: "fixture",
			tag: "v0",
			repository: "https://example.invalid",
			archives: {
				[actionlintPlatform()]: { file: "fixture.tar.gz", sha256: sha256Hex(bytes) },
			},
		};
		const cacheRoot = mkdtempSync(join(tmpdir(), "actionlint-tamper-"));
		const first = await installActionlint({ pin, archiveBytes: bytes, cacheRoot });
		writeFileSync(first.binary, "#!/bin/sh\nexit 0\n");
		const second = await installActionlint({ pin, cacheRoot });
		expect(readFileSync(second.binary, "utf8")).toBe("original\n");
	});

	test("an unsupported platform is an error, not a PATH fallback", () => {
		expect(() => actionlintPlatform("win32", "x64")).toThrow(/no pinned archive/);
	});

	test("the pinned binary accepts a valid workflow and rejects a missing needs context", async () => {
		const installed = await installActionlint();
		const root = mkdtempSync(join(tmpdir(), "actionlint-workflows-"));
		mkdirSync(join(root, ".github/workflows"), { recursive: true });
		writeFileSync(
			join(root, ".github/workflows/valid.yml"),
			'name: valid\n"on":\n  push:\njobs:\n  ok:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
		);
		await expect(lintWorkflows(root, installed)).resolves.toMatchObject({
			version: "1.7.12",
		});
		writeFileSync(
			join(root, ".github/workflows/invalid.yml"),
			[
				"name: invalid",
				'"on":',
				"  push:",
				"jobs:",
				"  broken:",
				"    runs-on: ubuntu-latest",
				"    steps:",
				"      - run: echo " + "$" + "{{ needs.missing.outputs.value }}",
				"",
			].join("\n"),
		);
		await expect(lintWorkflows(root, installed)).rejects.toThrow(/failed with exit code/);
	});

	test("a non-git tree loads runner labels from the config file", async () => {
		const installed = await installActionlint();
		const root = mkdtempSync(join(tmpdir(), "actionlint-labels-"));
		mkdirSync(join(root, ".github/workflows"), { recursive: true });
		writeFileSync(
			join(root, ".github/workflows/labels.yml"),
			[
				"name: labels",
				'"on":',
				"  push:",
				"jobs:",
				"  ok:",
				"    runs-on:",
				"      - self-hosted",
				"      - linux",
				"      - fixture-label",
				"    steps:",
				"      - run: echo ok",
				"",
			].join("\n"),
		);
		// Without a config file, actionlint rejects a label it does not know.
		await expect(lintWorkflows(root, installed)).rejects.toThrow(/failed with exit code/);
		writeFileSync(
			join(root, ".github/actionlint.yaml"),
			"self-hosted-runner:\n  labels:\n    - fixture-label\n",
		);
		await expect(lintWorkflows(root, installed)).resolves.toMatchObject({ version: "1.7.12" });
	});

	test("each workflow uses its designated runners", async () => {
		const root = join(import.meta.dir, "..");
		expect(existsSync(join(root, ".github/actionlint.yaml"))).toBe(false);
		const expected = "$" + "{{ fromJSON(vars.CI_RUNNER || '\"ubuntu-24.04\"') }}";
		// Keep OIDC publishing on hosted runners. The MCP publisher also pins a Linux x64
		// binary. The compatibility matrix needs a disposable self-hosted runner per job. The Docker
		// verification runs published code, so it needs a hosted machine that is then discarded.
		const overrides = new Map([
			[".github/workflows/npm-publish.yml", "ubuntu-24.04"],
			[".github/workflows/mcp-publish.yml", "ubuntu-24.04"],
			[".github/workflows/docker-verification.yml", "ubuntu-24.04"],
			[
				".github/workflows/better-auth-compat.yml",
				'[self-hosted, linux, "$' + '{{ vars.BETTER_AUTH_COMPAT_RUNNER_LABEL }}"]',
			],
		]);
		for (const file of await workflowFiles(root)) {
			const text = readFileSync(join(root, file), "utf8");
			const requiredRunner = overrides.get(file) ?? expected;
			for (const match of text.matchAll(/runs-on:\s*(.+)/g)) {
				expect(`${file}: ${match[1]?.trim()}`).toBe(`${file}: ${requiredRunner}`);
			}
		}
	});

	test("every workflow that tests as rolebook_contract also sets the fixture-setup URL", async () => {
		// The Drizzle and Prisma suites fail at load in required mode without a role that may create
		// their scratch databases and roles (docs/MAINTAINING.md).
		const root = join(import.meta.dir, "..");
		const contract = /ROLEBOOK_POSTGRES_TEST_URL=postgresql:\/\/rolebook_contract:/g;
		const setup =
			/ROLEBOOK_POSTGRES_SETUP_URL=postgresql:\/\/rolebook_fixture_setup:rolebook-fixture-setup@/g;
		const found: string[] = [];
		for (const file of await workflowFiles(root)) {
			const text = readFileSync(join(root, file), "utf8");
			const tests = [...text.matchAll(contract)].length;
			if (tests === 0) continue;
			found.push(file);
			expect(`${file}: ${[...text.matchAll(setup)].length}`).toBe(`${file}: ${tests}`);
			expect(`${file}: ${text.includes("provision-postgres.sh")}`).toBe(`${file}: true`);
		}
		expect(found).toContain(".github/workflows/better-auth-compat.yml");
	});

	test("download and extract failures stay in the installer", async () => {
		const platformId = actionlintPlatform();
		const cacheRoot = mkdtempSync(join(tmpdir(), "actionlint-download-"));
		const missing = {
			version: "fixture",
			tag: "v0",
			repository: "http://127.0.0.1:1",
			archives: { [platformId]: { file: "missing.tar.gz", sha256: "ab".repeat(32) } },
		};
		await expect(installActionlint({ pin: missing, platformId, cacheRoot })).rejects.toThrow(
			/Could not download/,
		);
		expect(() => archiveFor(missing, "no-such-platform")).toThrow(/no archive/);
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("no", { status: 404 }),
		});
		try {
			await expect(
				installActionlint({
					pin: { ...missing, repository: `http://127.0.0.1:${server.port}` },
					platformId,
					cacheRoot: join(cacheRoot, "http"),
				}),
			).rejects.toThrow(/HTTP 404/);
		} finally {
			server.stop(true);
		}
		const bytes = new Uint8Array([1, 2, 3, 4]);
		await expect(
			installActionlint({
				pin: {
					...missing,
					archives: { [platformId]: { file: "bad.tar.gz", sha256: sha256Hex(bytes) } },
				},
				platformId,
				archiveBytes: bytes,
				cacheRoot: join(cacheRoot, "extract"),
			}),
		).rejects.toThrow(/Could not extract/);
	});

	test("committed workflows pass the pinned actionlint", async () => {
		const root = join(import.meta.dir, "..");
		await expect(lintWorkflows(root)).resolves.toMatchObject({ version: "1.7.12" });
	});
});
