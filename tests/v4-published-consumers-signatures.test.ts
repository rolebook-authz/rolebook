import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isNetworkCode, REGISTRY } from "../scripts/release/published/container/npm";
import {
	type ReadManifest,
	readRegistryKeys,
	readSignedPackages,
} from "../scripts/release/published/container/signatures";
import { planTree, type TreeBuilder } from "../scripts/release/published/container/tree";
import { CONTAINER_SCRIPTS, stageScripts } from "../scripts/release/published/npm";
import { checkLock, checkSigned, tarballUrl } from "../scripts/release/published/plan";
import { REASONS, type Reason } from "../scripts/release/published/reasons";
import { NPM } from "../scripts/release/published/registry";

const temporary: string[] = [];
function directory(): string {
	const path = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-signatures-test-")));
	temporary.push(path);
	return path;
}
afterEach(() => {
	for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const digest = (text: string) => `sha512-${createHash("sha512").update(text).digest("base64")}`;
const packages: Record<string, { version?: string; [key: string]: unknown }> = {
	"": { dependencies: { parent: "1.0.0" } },
	"node_modules/parent": locked("parent", "1.0.0"),
	"node_modules/shared": locked("shared", "2.0.0"),
	// The same name twice, at another version and depth, and one copy of a version seen before.
	"node_modules/parent/node_modules/shared": locked("shared", "1.0.0"),
	"node_modules/shared/node_modules/@scope/leaf": locked("@scope/leaf", "3.0.0-rc.1"),
	"node_modules/parent/node_modules/@scope/leaf": locked("@scope/leaf", "3.0.0-rc.1"),
	// Never installed here, so npm audit signatures says nothing about it.
	"node_modules/@scope/other-platform": {
		...locked("@scope/other-platform", "1.0.0"),
		optional: true,
		os: ["none"],
	},
};
function locked(name: string, version: string) {
	return {
		version,
		resolved: tarballUrl(name, version),
		integrity: digest(`${name}@${version}`),
	};
}
type Locked = ReturnType<typeof locked>;
const lockWith = (change: Record<string, Partial<Locked>> = {}) =>
	checkLock(
		JSON.stringify({
			lockfileVersion: 3,
			packages: {
				...packages,
				...Object.fromEntries(
					Object.entries(change).map(([path, value]) => [path, { ...packages[path], ...value }]),
				),
			},
		}),
		{ parent: "1.0.0" },
		[],
	);

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const KEY_ID = "SHA256:test";
const keysTarget = (change: { keyUsage?: string; end?: string } = {}) =>
	JSON.stringify({
		keys: [
			{ keyId: "SHA256:other", keyUsage: "npm:attestations", publicKey: { rawBytes: "AA==" } },
			{
				keyId: KEY_ID,
				keyUsage: change.keyUsage ?? "npm:signatures",
				publicKey: {
					rawBytes: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
					validFor: { start: "2020-01-01T00:00:00.000Z", ...(change.end && { end: change.end }) },
				},
			},
		],
	});
const signature = (message: string, keyid = KEY_ID) => ({
	keyid,
	sig: sign("sha256", Buffer.from(message), privateKey).toString("base64"),
});

describe("registry keys", () => {
	test("takes only npm's signing keys, with their expiry", () => {
		const [key, ...rest] = readRegistryKeys(keysTarget());
		expect(rest).toEqual([]);
		expect(key).toMatchObject({ keyid: KEY_ID, expires: null });
		expect(key?.pemkey.replace(/\s/g, "")).toBe(
			publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\s/g, ""),
		);
		const end = "2025-01-29T00:00:00.000Z";
		expect(readRegistryKeys(keysTarget({ end }))[0]?.expires).toBe(end);
	});

	test("does not go on without a signing key", () => {
		expect(() => readRegistryKeys(keysTarget({ keyUsage: "npm:attestations" }))).toThrow(
			"TRUST_ROOT_UNAVAILABLE",
		);
		for (const text of ["{", "{}"]) expect(() => readRegistryKeys(text)).toThrow();
	});
});

describe("signed integrity of every locked package", () => {
	const all = [
		"@scope/leaf@3.0.0-rc.1",
		"@scope/other-platform@1.0.0",
		"parent@1.0.0",
		"shared@1.0.0",
		"shared@2.0.0",
	];
	const parts = (spec: string) => {
		const at = spec.lastIndexOf("@");
		return { name: spec.slice(0, at), version: spec.slice(at + 1) };
	};
	const answer = (spec: string) => {
		const integrity = digest(spec);
		const signatures = [signature(spec)];
		return {
			_id: spec,
			...parts(spec),
			_integrity: integrity,
			_signatures: signatures,
			dist: { integrity, signatures },
		};
	};
	const run = (manifest: ReadManifest, timeoutMs = 5000) =>
		readSignedPackages(packages, readRegistryKeys(keysTarget()), manifest, {
			cache: "/cache",
			timeoutMs,
		});

	test("reads every name and version once, nested and other-platform packages included", async () => {
		const calls: [string, Record<string, unknown>][] = [];
		const signed = await run(async (spec, options) => {
			calls.push([spec, options]);
			return answer(spec);
		});
		expect(calls.map(([spec]) => spec).sort()).toEqual(all);
		for (const [, options] of calls)
			expect(options).toMatchObject({
				registry: REGISTRY,
				"//registry.npmjs.org/:_keys": [{ keyid: KEY_ID }],
				verifySignatures: true,
				cache: "/cache",
			});
		// The locked integrity never reaches the library, so a match cannot come from the lock.
		expect(calls.some(([, options]) => "integrity" in options)).toBe(false);
		expect(signed.map(({ name, version }) => `${name}@${version}`).sort()).toEqual(all);
		checkSigned(lockWith(), signed);
	});

	test("refuses a locked digest that the registry did not sign, at any place in the lock", async () => {
		const signed = await run(async (spec) => answer(spec));
		for (const path of Object.keys(packages).filter(Boolean)) {
			// Same name, same version, a well-formed digest of other bytes.
			const changed = lockWith({ [path]: { integrity: digest("other bytes") } });
			expect(() => checkSigned(changed, signed)).toThrow("INTEGRITY_MISMATCH");
		}
	});

	test("refuses a locked package without a signed digest", async () => {
		const signed = await run(async (spec) => answer(spec));
		for (const spec of all) {
			const { name, version } = parts(spec);
			const partial = signed.filter((entry) => entry.name !== name || entry.version !== version);
			expect(partial).toHaveLength(signed.length - 1);
			expect(() => checkSigned(lockWith(), partial)).toThrow("SIGNATURE_MISSING");
		}
		for (const missing of [undefined, null, {}, [], [null]])
			expect(() => checkSigned(lockWith(), missing)).toThrow("SIGNATURE_MISSING");
		// Two answers for one package, in either order.
		const other = { ...parts("parent@1.0.0"), integrity: digest("other bytes") };
		for (const twice of [
			[...signed, other],
			[other, ...signed],
		])
			expect(() => checkSigned(lockWith(), twice)).toThrow("SIGNATURE_CHECK_FAILED");
	});

	test("refuses a record without proof of verification or for another package", async () => {
		const good = answer("parent@1.0.0");
		for (const [change, reason] of [
			// The fields that pacote returns unverified, without what makes it verify.
			[{ dist: undefined }, "SIGNATURE_MISSING"],
			[{ dist: { integrity: good.dist.integrity } }, "SIGNATURE_MISSING"],
			[{ dist: { ...good.dist, signatures: [] } }, "SIGNATURE_MISSING"],
			[{ dist: { ...good.dist, signatures: "text" } }, "SIGNATURE_MISSING"],
			[{ dist: { signatures: good.dist.signatures } }, "SIGNATURE_CHECK_FAILED"],
			// Contradictions between the evidence and the result.
			[{ dist: { ...good.dist, integrity: digest("other bytes") } }, "SIGNATURE_CHECK_FAILED"],
			[{ _integrity: digest("other bytes") }, "SIGNATURE_CHECK_FAILED"],
			[{ _signatures: undefined }, "SIGNATURE_CHECK_FAILED"],
			[{ _signatures: [] }, "SIGNATURE_CHECK_FAILED"],
			[{ _signatures: [signature("other")] }, "SIGNATURE_CHECK_FAILED"],
			[{ _signatures: [...good._signatures, ...good._signatures] }, "SIGNATURE_CHECK_FAILED"],
			// Both agree, but not on one SHA-512 digest.
			...["sha1-AAAA", `${good._integrity} ${good._integrity}`, ""].map(
				(integrity) =>
					[
						{ _integrity: integrity, dist: { ...good.dist, integrity } },
						"SIGNATURE_CHECK_FAILED",
					] as const,
			),
			[{ _id: "parent@1.0.1" }, "SIGNATURE_CHECK_FAILED"],
			[{ name: "other" }, "SIGNATURE_CHECK_FAILED"],
			[{ version: "1.0.1" }, "SIGNATURE_CHECK_FAILED"],
			[{ _integrity: undefined }, "SIGNATURE_CHECK_FAILED"],
		] as const) {
			const result = run(async (spec) =>
				spec === good._id ? { ...good, ...change } : answer(spec),
			);
			await expect(result).rejects.toMatchObject({ reason, subject: "parent" });
			expect(REASONS[reason]).toBe(1);
		}
	});

	test("separates a wrong signature from an unavailable registry", async () => {
		for (const [code, reason, exit] of [
			["EINTEGRITYSIGNATURE", "SIGNATURE_INVALID", 1],
			["EMISSINGSIGNATUREKEY", "SIGNATURE_CHECK_FAILED", 1],
			["EEXPIREDSIGNATUREKEY", "SIGNATURE_CHECK_FAILED", 1],
			["E404", "SIGNATURE_CHECK_FAILED", 1],
			["ETARGET", "SIGNATURE_CHECK_FAILED", 1],
			[undefined, "SIGNATURE_CHECK_FAILED", 1],
			["E503", "REGISTRY_UNAVAILABLE", 2],
			["ECONNRESET", "REGISTRY_UNAVAILABLE", 2],
			["EIDLETIMEOUT", "REGISTRY_UNAVAILABLE", 2],
		] as const) {
			const result = run(async () => {
				throw Object.assign(new Error("private detail"), { code });
			});
			await expect(result).rejects.toMatchObject({ message: reason, reason });
			expect(REASONS[reason]).toBe(exit);
		}
		for (const name of ["CONNECTION", "IDLE", "RESPONSE", "TRANSFER"])
			expect(isNetworkCode(`E${name}TIMEOUT`)).toBe(true);
	});

	test("stops every open request at the deadline and after the first failure", async () => {
		const signals: AbortSignal[] = [];
		const wait = (options: Record<string, unknown>) =>
			new Promise<never>((_, reject) => {
				const signal = options.signal as AbortSignal;
				signals.push(signal);
				signal.addEventListener("abort", () => reject(signal.reason));
			});
		await expect(run((_, options) => wait(options), 20)).rejects.toThrow("STAGE_TIMEOUT");
		await expect(
			run(async (spec, options) => {
				if (spec === "parent@1.0.0") return { ...answer(spec), dist: {} };
				return wait(options);
			}),
		).rejects.toThrow("SIGNATURE_MISSING");
		expect(signals).toHaveLength(all.length * 2 - 1);
		expect(signals.every(({ aborted }) => aborted)).toBe(true);
	});

	test("asks only for exact registry versions", async () => {
		for (const version of [undefined, "latest", "^1.0.0", "git+ssh://git@example.com/a.git", "1"])
			await expect(
				readSignedPackages(
					{ "node_modules/a": { version } },
					[],
					async () => {
						throw new Error("must not be called");
					},
					{ cache: "/cache", timeoutMs: 1000 },
				),
			).rejects.toThrow("LOCK_INVALID");
	});
});

/** npm's bundled libraries, only from the npm release that the live check pins. */
function pinnedNpm(): NodeJS.Require | undefined {
	const command = Bun.which("npm");
	if (!command) return undefined;
	const manifest = join(dirname(dirname(realpathSync(command))), "package.json");
	if (!existsSync(manifest)) return undefined;
	const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
	if (name !== "npm" || version !== NPM.version) return undefined;
	return createRequire(manifest);
}
const npm = pinnedNpm();
const pacote: ReadManifest | undefined = npm?.("pacote").manifest;

// Skipped where another npm is installed. The tests above use the results this library returns.
describe.skipIf(!pacote)(`registry signatures with the pacote of npm ${NPM.version}`, () => {
	type Dist = {
		tarball: string;
		integrity?: string;
		shasum?: string;
		signatures?: { keyid: string; sig: string }[];
	};
	const at = "2024-01-01T00:00:00.000Z";
	async function verify(
		options: {
			dist?: (dist: Dist) => void;
			record?: Record<string, unknown>;
			respond?: () => Response;
			end?: string;
		} = {},
	) {
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => {
				if (options.respond) return options.respond();
				const entry = locked("a", "1.0.0");
				const dist: Dist = {
					tarball: entry.resolved,
					integrity: entry.integrity,
					signatures: [signature(`a@1.0.0:${entry.integrity}`)],
				};
				options.dist?.(dist);
				return Response.json({
					name: "a",
					"dist-tags": { latest: "1.0.0" },
					time: { "1.0.0": at },
					versions: { "1.0.0": { name: "a", version: "1.0.0", ...options.record, dist } },
				});
			},
		});
		try {
			return await readSignedPackages(
				{ "": {}, "node_modules/a": { version: "1.0.0" } },
				readRegistryKeys(keysTarget(options.end ? { end: options.end } : {})),
				pacote as ReadManifest,
				{
					cache: join(directory(), "_cacache"),
					timeoutMs: 20_000,
					registry: server.url.href,
				},
			);
		} finally {
			await server.stop(true);
		}
	}
	const refuses = async (reason: Reason, options: Parameters<typeof verify>[0]) => {
		await expect(verify(options)).rejects.toThrow(reason);
	};

	test("returns the digest that the registry key signed", async () => {
		const signed = await verify();
		expect(signed).toEqual([
			{ name: "a", version: "1.0.0", integrity: locked("a", "1.0.0").integrity },
		]);
		checkSigned({ "node_modules/a": locked("a", "1.0.0") }, signed);
		// The registry can sign other bytes than those locked: npm audit signatures passes that.
		const other = { ...locked("a", "1.0.0"), integrity: digest("other bytes") };
		expect(() => checkSigned({ "node_modules/a": other }, signed)).toThrow("INTEGRITY_MISMATCH");
	});

	test("refuses a changed digest, a broken, borrowed or absent signature and a wrong key", async () => {
		await refuses("SIGNATURE_INVALID", {
			dist: (dist) => {
				dist.integrity = digest("other bytes");
			},
		});
		await refuses("SIGNATURE_INVALID", {
			dist: (dist) => {
				dist.signatures = [signature(`b@1.0.0:${dist.integrity}`)];
			},
		});
		// A complete, validly signed record of another package.
		await refuses("SIGNATURE_CHECK_FAILED", {
			record: { name: "b" },
			dist: (dist) => {
				dist.signatures = [signature(`b@1.0.0:${dist.integrity}`)];
			},
		});
		await refuses("SIGNATURE_MISSING", {
			dist: (dist) => {
				delete dist.signatures;
			},
		});
		await refuses("SIGNATURE_MISSING", {
			dist: (dist) => {
				dist.signatures = [];
			},
		});
		await refuses("SIGNATURE_CHECK_FAILED", {
			dist: (dist) => {
				dist.signatures = [signature(`a@1.0.0:${dist.integrity}`, "SHA256:unknown")];
			},
		});
		await refuses("SIGNATURE_CHECK_FAILED", { end: "2023-01-01T00:00:00.000Z" });
	});

	test("refuses results that pacote returns without verifying anything", async () => {
		const { integrity } = locked("a", "1.0.0");
		// Not a signature by any key. pacote accepts each record and returns these fields as they are.
		const forged = {
			_integrity: integrity,
			_signatures: [{ keyid: KEY_ID, sig: "forged" }],
		};
		await refuses("SIGNATURE_MISSING", {
			record: forged,
			dist: (dist) => {
				delete dist.signatures;
			},
		});
		await refuses("SIGNATURE_MISSING", {
			record: forged,
			dist: (dist) => {
				dist.signatures = [];
			},
		});
		await refuses("SIGNATURE_CHECK_FAILED", {
			record: forged,
			dist: (dist) => {
				delete dist.integrity;
				dist.signatures = forged._signatures;
			},
		});
	});

	test("replaces forged fields when it verifies, and refuses a signed SHA-1", async () => {
		const { integrity } = locked("a", "1.0.0");
		const forged = {
			_integrity: digest("other bytes"),
			_signatures: [{ keyid: KEY_ID, sig: "x" }],
		};
		expect(await verify({ record: forged })).toEqual([{ name: "a", version: "1.0.0", integrity }]);
		// pacote verifies this one, but over a digest that the lock never uses.
		const shasum = createHash("sha1").update("a").digest("hex");
		await refuses("SIGNATURE_CHECK_FAILED", {
			dist: (dist) => {
				delete dist.integrity;
				dist.shasum = shasum;
				dist.signatures = [
					signature(`a@1.0.0:sha1-${Buffer.from(shasum, "hex").toString("base64")}`),
				];
			},
		});
	});

	test("tells an absent package and an unavailable registry apart", async () => {
		const status = (code: number) => ({ respond: () => new Response("{}", { status: code }) });
		await Promise.all([
			refuses("SIGNATURE_CHECK_FAILED", status(404)),
			// Two retries with the library's own delays come first.
			refuses("REGISTRY_UNAVAILABLE", status(503)),
		]);
	}, 30_000);
});

describe.skipIf(!npm)(`the install plan of npm ${NPM.version}`, () => {
	const optional = (name: string, change: object = {}) => ({
		...locked(name, "1.0.0"),
		optional: true,
		...change,
	});
	const tree: Record<string, object> = {
		"node_modules/parent": {
			...locked("parent", "1.0.0"),
			dependencies: { shared: "1.0.0" },
			optionalDependencies: { here: "1.0.0", there: "1.0.0", engine: "1.0.0" },
		},
		"node_modules/shared": { ...locked("shared", "2.0.0"), optional: true },
		"node_modules/parent/node_modules/shared": locked("shared", "1.0.0"),
		"node_modules/here": optional("here", {
			os: [process.platform],
			dependencies: { shared: "2.0.0" },
		}),
		"node_modules/there": optional("there", {
			os: [`!${process.platform}`],
			dependencies: { helper: "1.0.0", shared: "2.0.0" },
		}),
		// Names no platform itself. Only the package for another platform needs it.
		"node_modules/helper": optional("helper"),
		"node_modules/engine": optional("engine", { engines: { node: "<1" } }),
	};
	const omitted = ["node_modules/there", "node_modules/helper", "node_modules/engine"];
	const plan = (packages = tree) => {
		const project = directory();
		const root = { name: "consumer", dependencies: { parent: "1.0.0" } };
		writeFileSync(join(project, "package.json"), JSON.stringify(root));
		writeFileSync(
			join(project, "package-lock.json"),
			JSON.stringify({ ...root, lockfileVersion: 3, packages: { "": root, ...packages } }),
		);
		return planTree(project, packages, npm?.("@npmcli/arborist") as TreeBuilder, {
			cache: join(directory(), "_cacache"),
			npm: NPM.version,
			registry: REGISTRY,
		});
	};

	test("leaves out only packages for another platform or runtime and what only they need", async () => {
		expect((await plan()).sort()).toEqual(
			Object.keys(tree)
				.filter((path) => !omitted.includes(path))
				.sort(),
		);
	});

	test("notices an optional package that never reached the lock", async () => {
		const { "node_modules/here": _, ...rest } = tree;
		await expect(plan(rest)).rejects.toMatchObject({
			reason: "INSTALL_INCOMPLETE",
			subject: "here",
		});
	});
});

describe("container scripts", () => {
	const source = join(import.meta.dir, "../scripts/release/published/container");

	test("stages exactly the files that the stages load", () => {
		const loaded = new Set<string>();
		const visit = (file: string) => {
			if (loaded.has(file)) return;
			loaded.add(file);
			const text = readFileSync(join(source, file), "utf8");
			for (const { path } of new Bun.Transpiler({ loader: "ts" }).scanImports(text))
				if (path.startsWith(".")) visit(path.replace(/^\.\//, ""));
		};
		for (const entry of ["acquire.ts", "install.ts", "execute.ts"]) visit(entry);
		expect([...loaded].sort()).toEqual(CONTAINER_SCRIPTS);
	});

	test("leaves other files in the folder behind", () => {
		const from = join(directory(), "container");
		mkdirSync(join(from, "nested"), { recursive: true });
		for (const file of [...CONTAINER_SCRIPTS, "notes.txt", ".env", "nested/task.ts"])
			writeFileSync(join(from, file), file);
		const to = join(directory(), "scripts");
		stageScripts(from, to);
		expect(readdirSync(to).sort()).toEqual(CONTAINER_SCRIPTS);
		rmSync(join(from, "tree.ts"));
		expect(() => stageScripts(from, join(directory(), "scripts"))).toThrow();
	});
});
