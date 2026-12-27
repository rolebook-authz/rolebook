import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as files from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { diffImportPlans } from "@rolebook/migrate";
import {
	CASBIN_FINDING_GUIDANCE,
	CASBIN_PLAN_ISSUE_GUIDANCE,
	CASBIN_REPORT_NOTE,
	planCasbinImport,
} from "@rolebook/migrate/casbin";
import { CASBIN_HELP, createFlags, readBoundedText, writeNewFile } from "../src/commands/casbin.js";
import { MIGRATE_HELP, MIGRATE_PLAN_HELP } from "../src/commands/sharing-storage.js";
import { casbinPlanner, loadMigrateCasbin } from "../src/peers.js";
import { run } from "./harness.js";
import { project } from "./temp.js";

const FIXTURES = join(import.meta.dir, "../../../verification/comparison/casbin/fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const MODEL = fixture("domain.guide-order.conf");
const POLICY = fixture("domain.csv");
const ARGS = ["migrate", "casbin", "--model", "model.conf", "--policy", "policy.csv"];
const sha256 = (value: string | Uint8Array) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;

/** Runs the command on a model and a policy, given as text or bytes. */
async function analyze(
	model: string | Uint8Array,
	policy: string | Uint8Array,
	...flags: string[]
) {
	const cwd = project({});
	writeFileSync(join(cwd, "model.conf"), model);
	writeFileSync(join(cwd, "policy.csv"), policy);
	const result = await run([...ARGS, ...flags], { cwd });
	expect(readdirSync(cwd).sort()).toEqual(["model.conf", "policy.csv"]);
	return result;
}

describe("rolebook migrate casbin", () => {
	test("reports a recognized model as text and exits 0", async () => {
		const result = await analyze(MODEL, POLICY);
		expect(result).toEqual({
			code: 0,
			stderr: "",
			stdout: `Status: recognized
Profile: domain_rbac
Model digest: ${sha256(MODEL)}
Policy digest: ${sha256(POLICY)}
Rows: 9 (4 policy, 5 role links)
Effects: 3 allow, 1 deny
Distinct: 2 users, 3 roles, 2 domains, 1 objects, 2 actions
Longest role chain: 2
Findings: 0
${CASBIN_REPORT_NOTE}
`,
		});
	});

	test("exits 1 for input that needs review or is refused, with fixed guidance", async () => {
		const reviewed = await analyze(
			fixture("ledger-unguarded.conf"),
			fixture("ledger-unguarded.csv"),
		);
		expect(reviewed.code).toBe(1);
		expect(reviewed.stdout).toContain("Status: review_required\nProfile: abac\n");
		for (const [code, place] of [
			["UNSUPPORTED_ROLE_DEFINITION", "model"],
			["MATCHER_ATTRIBUTE", "model line 11"],
		] as const)
			expect(reviewed.stdout).toContain(
				`\n  review_required ${code} (${place}): ${CASBIN_FINDING_GUIDANCE[code]}\n`,
			);
		const refused = await analyze(MODEL, "p, role:reader");
		expect(refused.code).toBe(1);
		expect(refused.stdout).toContain("  refused ROW_ARITY (policy line 1): ");
		const truncated = await analyze(MODEL, "p\n".repeat(200));
		expect(truncated.code).toBe(1);
		expect(truncated.stdout).toContain(
			"\nFindings: 128 (more were left out, so the input is refused)\n",
		);
	});

	test("prints the analyzer's report as JSON", async () => {
		const { analyzeCasbin } = await loadMigrateCasbin();
		for (const [name, code] of [
			["domain", 0],
			["rbac", 1],
		] as const) {
			const model = fixture(`${name}.guide-order.conf`);
			const policy = fixture(`${name}.csv`);
			const result = await analyze(model, policy, "--json");
			expect(result.code).toBe(code);
			expect(JSON.parse(result.stdout)).toEqual(analyzeCasbin({ model, policy }));
		}
	});

	test("never prints text from the files", async () => {
		const secret = "zq7secret";
		const model = MODEL.replace("r.obj == p.obj", `${secret}(r.obj.${secret}, "${secret}")`);
		const policy = `p, ${secret}, ${secret}, ${secret}, ${secret}, ${secret}\n${secret}\n"${secret}`;
		for (const flags of [[], ["--json"]]) {
			const result = await analyze(model, policy, ...flags);
			expect(result.code).toBe(1);
			expect(result.stdout).toContain("UNKNOWN_ROW_EFFECT");
			expect(result.stdout + result.stderr).not.toContain(secret);
		}
	});
});

describe("bounds and encoding", () => {
	const comments = (bytes: number) =>
		`#${"a".repeat(62)}\n`.repeat(Math.ceil(bytes / 64)).slice(0, bytes);
	const fill = (text: string, limit: number) =>
		`${text}\n${comments(limit - Buffer.byteLength(text) - 1)}`;

	test("files at the limits are read whole", async () => {
		const [model, policy] = [fill(MODEL, 65_536), fill(POLICY, 1_048_576)];
		const result = await analyze(model, policy, "--json");
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({
			modelDigest: sha256(model),
			policyDigest: sha256(policy),
		});
	});

	test("an oversized file is refused with exit 1, wherever the read stops in a character", async () => {
		const { analyzeCasbin } = await loadMigrateCasbin();
		for (const character of ["a", "é", "€", "𝒳"])
			for (const offset of [0, 1, 2, 3]) {
				const model = `${"a".repeat(65_536 - offset)}${character.repeat(4)}bbbb`;
				const result = await analyze(model, POLICY, "--json");
				const report = JSON.parse(result.stdout);
				expect({ character, offset, code: result.code }).toEqual({ character, offset, code: 1 });
				expect(report.findings).toEqual([
					{ code: "MODEL_TOO_LARGE", severity: "refused", source: "model" },
				]);
				// The digest is the one the library gives for the whole text.
				expect(report.modelDigest).toBe(analyzeCasbin({ model, policy: POLICY }).modelDigest);
			}
		const policy = await analyze(MODEL, `${fill(POLICY, 1_048_576)}é`);
		expect(policy.code).toBe(1);
		expect(policy.stdout).toContain("  refused POLICY_TOO_LARGE (policy): ");
	});

	test("at most one byte past the limit is read", async () => {
		// The invalid byte sits right after the last byte that is read.
		const model = Buffer.concat([Buffer.from("a".repeat(65_537)), Buffer.from([0xff])]);
		expect((await analyze(model, POLICY)).code).toBe(1);
		const within = Buffer.concat([Buffer.from("a".repeat(65_536)), Buffer.from([0xff])]);
		expect((await analyze(within, POLICY)).code).toBe(2);
	});

	test("invalid UTF-8 is exit 2, and a character the file cuts short is invalid", async () => {
		for (const bytes of [[0xff], [0xc3], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xc0, 0x80]]) {
			const text = Buffer.concat([Buffer.from(`${POLICY}#`), Buffer.from(bytes)]);
			expect(await analyze(MODEL, text)).toEqual({
				code: 2,
				stdout: "",
				stderr: "rolebook: policy.csv is not valid UTF-8\n",
			});
		}
	});

	test("a byte-order mark is kept, so the digest covers the file's own bytes", async () => {
		const result = await analyze(`\ufeff${MODEL}`, POLICY, "--json");
		expect(result.code).toBe(1);
		expect(JSON.parse(result.stdout)).toMatchObject({
			modelDigest: sha256(`\ufeff${MODEL}`),
			findings: [{ code: "UNSUPPORTED_WHITESPACE", source: "model", line: 1 }],
		});
	});
});

describe("arguments and files", () => {
	test("usage errors exit 2 and print no report", async () => {
		const cwd = project({ "model.conf": MODEL, "policy.csv": POLICY });
		for (const [argv, message] of [
			[[], "--model is required"],
			[["--model", "model.conf"], "--policy is required"],
			[["--policy", "policy.csv"], "--model is required"],
			[["--model", "model.conf", "--policy"], "--policy needs a value"],
			[["--model", "--help", "--policy", "policy.csv"], "--model needs a value"],
			[["--model=--help", "--policy", "policy.csv"], "--model needs a value"],
			[["--model", "-h", "--policy", "policy.csv"], "--model needs a value"],
			[["--model", "model.conf", "--policy", "-h"], "--policy needs a value"],
			[["--model", "model.conf", "--policy", "policy.csv", "--help"], "Unknown option --help"],
			[["--model", "model.conf", "--policy", "policy.csv", "x"], "Unexpected argument x"],
			[["--config", "x"], "Unknown option --config"],
		] as const) {
			expect(await run(["migrate", "casbin", ...argv], { cwd })).toEqual({
				code: 2,
				stdout: "",
				stderr: `rolebook: ${message}\nRun rolebook --help for usage.\n`,
			});
		}
	});

	test("a missing or non-regular file is exit 2", async () => {
		const cwd = project({ "model.conf": MODEL, "policy.csv": POLICY });
		mkdirSync(join(cwd, "folder"));
		symlinkSync(join(cwd, "policy.csv"), join(cwd, "link.csv"));
		execFileSync("mkfifo", [join(cwd, "pipe")]);
		for (const [path, message] of [
			["none.csv", "No file at none.csv"],
			["policy.csv/x", "No file at policy.csv/x"],
			["folder", "folder is not a file"],
			["pipe", "pipe is not a file"],
			["link.csv", "link.csv is a symbolic link; give the file it points to"],
			["policy.csv/", '"policy.csv/" is not a file path'],
			["folder/", '"folder/" is not a file path'],
			["policy.csv\\", '"policy.csv\\\\" is not a file path'],
			["a\0b", '"a\\u0000b" is not a file path'],
		] as const) {
			const result = await run(["migrate", "casbin", "--model", "model.conf", "--policy", path], {
				cwd,
			});
			expect(result).toEqual({ code: 2, stdout: "", stderr: `rolebook: ${message}\n` });
		}
	});
});

describe("a file that changes while it is read", () => {
	const spies: { mockRestore(): void }[] = [];
	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
	});
	/** Makes the opened handle answer differently, and records whether it was closed. */
	function openWith(changes: (handle: files.FileHandle) => void) {
		const closed: boolean[] = [];
		const open = files.open;
		spies.push(
			spyOn(files, "open").mockImplementation(async (...args) => {
				const handle = await open(...args);
				const close = handle.close.bind(handle);
				handle.close = async () => {
					closed.push(true);
					await close();
				};
				changes(handle);
				return handle;
			}),
		);
		return closed;
	}

	test("a replaced file or a failed read is refused, and the handle is closed", async () => {
		const cwd = project({ "model.conf": MODEL });
		const replaced = openWith((handle) => {
			const stat = handle.stat.bind(handle);
			handle.stat = (async () => Object.assign(await stat(), { ino: 1 })) as never;
		});
		await expect(readBoundedText("model.conf", cwd, 10)).rejects.toMatchObject({
			code: "FILE",
			exitCode: 2,
			message: "model.conf changed while it was opened",
		});
		expect(replaced).toEqual([true]);
		spies.pop()?.mockRestore();
		const failed = openWith((handle) => {
			handle.read = () => Promise.reject(new Error("EIO: secret detail"));
		});
		await expect(readBoundedText("model.conf", cwd, 10)).rejects.toMatchObject({
			code: "FILE",
			message: "Could not read model.conf",
		});
		expect(failed).toEqual([true]);
	});

	test("short reads are continued up to the limit", async () => {
		const cwd = project({ "model.conf": "abcdefgh" });
		openWith((handle) => {
			const read = handle.read.bind(handle) as (...args: unknown[]) => unknown;
			handle.read = ((buffer: Uint8Array, offset: number, length: number) =>
				read(buffer, offset, Math.min(length, 3), null)) as never;
		});
		expect(await readBoundedText("model.conf", cwd, 8)).toBe("abcdefgh");
		expect(await readBoundedText("model.conf", cwd, 4)).toBe("abcde");
	});
});

describe("rolebook migrate casbin --emit-plan", () => {
	const PLAN = ["--emit-plan", "--json", "--import-id", "guide-1", "--resource-type", "report"];
	const INPUT = { "model.conf": MODEL, "policy.csv": POLICY };
	const plan = (cwd: string, ...flags: string[]) => run([...ARGS, ...PLAN, ...flags], { cwd });
	const expected = (domainType?: string) =>
		planCasbinImport({
			model: MODEL,
			policy: POLICY,
			importId: "guide-1",
			resourceType: "report",
			...(domainType === undefined ? {} : { domainType }),
		});

	test("prints the planner's own result, which works once parsed again", async () => {
		const cwd = project(INPUT);
		for (const domainType of [undefined, "workspace"]) {
			const flags = domainType === undefined ? [] : ["--domain-type", domainType];
			const result = await plan(cwd, ...flags);
			expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
			const printed = JSON.parse(result.stdout);
			expect(printed).toEqual(JSON.parse(JSON.stringify(expected(domainType))));
			expect(printed.plan.domainType).toBe(domainType ?? "tenant");
			for (const tenant of printed.plan.tenants)
				expect(diffImportPlans(undefined, tenant.plan).create).toEqual(tenant.plan.assignments);
		}
		expect(readdirSync(cwd).sort()).toEqual(["model.conf", "policy.csv"]);
	});

	test("--out creates a private file with the same bytes, and prints only totals", async () => {
		const cwd = project(INPUT);
		const printed = await plan(cwd);
		const written = await plan(cwd, "--out", "plan.json");
		expect(written).toEqual({
			code: 0,
			stdout: `${JSON.stringify({ ok: true, out: "plan.json", tenants: 2, assignments: 6 }, null, 2)}\n`,
			stderr: "",
		});
		expect(readFileSync(join(cwd, "plan.json"), "utf8")).toBe(printed.stdout);
		expect(lstatSync(join(cwd, "plan.json")).mode & 0o777).toBe(0o600);
	});

	test("--out never replaces a file or follows a symbolic link", async () => {
		const cwd = project({ ...INPUT, "taken.json": "keep" });
		mkdirSync(join(cwd, "folder"));
		symlinkSync(join(cwd, "taken.json"), join(cwd, "link.json"));
		symlinkSync(join(cwd, "nothing.json"), join(cwd, "dangling.json"));
		const before = readdirSync(cwd).sort();
		for (const [out, message] of [
			["taken.json", "taken.json already exists; choose a new file"],
			["link.json", "link.json already exists; choose a new file"],
			["dangling.json", "dangling.json already exists; choose a new file"],
			["folder", "folder already exists; choose a new file"],
			["policy.csv", "policy.csv already exists; choose a new file"],
			["none/plan.json", "Could not create none/plan.json"],
			["folder/", '"folder/" is not a file path'],
			["a\0b", '"a\\u0000b" is not a file path'],
		] as const)
			expect({ out, result: await plan(cwd, "--out", out) }).toEqual({
				out,
				result: { code: 2, stdout: "", stderr: `rolebook: ${message}\n` },
			});
		expect(readdirSync(cwd).sort()).toEqual(before);
		expect(readFileSync(join(cwd, "taken.json"), "utf8")).toBe("keep");
		expect(readFileSync(join(cwd, "policy.csv"), "utf8")).toBe(POLICY);
	});

	test("a refusal exits 1 with redacted JSON, and writes nothing", async () => {
		const secret = "zq7secret";
		const cwd = project({
			...INPUT,
			"review.csv": `${POLICY}\np, user:${secret}, north, ${secret}, read, allow`,
			"refused.csv": `${secret}, "`,
			"long.csv": `${POLICY}\np, role:reader, north, ${secret.repeat(20)}, read, allow`,
			"action.csv": `${POLICY}\np, role:reader, north, report-7, ${secret}/x, allow`,
		});
		const before = readdirSync(cwd).sort();
		for (const [policy, code] of [
			["review.csv", "NOT_RECOGNIZED"],
			["refused.csv", "NOT_RECOGNIZED"],
			["long.csv", "ENCODED_ID_TOO_LONG"],
			["action.csv", "UNSUPPORTED_ACTION_NAME"],
		] as const)
			for (const out of [[], ["--out", "plan.json"], ["--out", "model.conf"]]) {
				const argv = ["migrate", "casbin", "--model", "model.conf", "--policy", policy];
				const result = await run([...argv, ...PLAN, ...out], { cwd });
				expect({ policy, code: result.code, stderr: result.stderr }).toEqual({
					policy,
					code: 1,
					stderr: "",
				});
				const refusal = JSON.parse(result.stdout);
				expect(Object.keys(refusal).sort()).toEqual(["issues", "ok", "report", "truncated"]);
				expect(refusal.ok).toBe(false);
				expect(refusal.issues).toHaveLength(1);
				expect(refusal.issues[0]).toMatchObject({
					code,
					guidance: CASBIN_PLAN_ISSUE_GUIDANCE[code],
				});
				expect(result.stdout).not.toContain(secret);
				expect(result.stdout).not.toContain("user:ana");
			}
		expect(readdirSync(cwd).sort()).toEqual(before);
		expect(readFileSync(join(cwd, "model.conf"), "utf8")).toBe(MODEL);
	});

	test("many domains with a long policy are refused, and nothing is written", async () => {
		const lines = (count: number, line: (index: number) => string) =>
			[...Array(count).keys()].map(line).join("\n");
		// The largest input the analyzer takes: 10,000 rows, and no user reaches any of them.
		const policy = `${lines(
			127,
			(index) => `p, role:r, zq7, 1, ${`a${index}`.padEnd(122, "x")}, allow`,
		)}\n${lines(9_872, (index) => `g, role:r, role:s, zq7-${index}`)}`;
		const cwd = project({ "model.conf": MODEL, "policy.csv": policy });
		for (const out of [[], ["--out", "plan.json"]]) {
			const { code, stdout, stderr } = await plan(cwd, ...out);
			expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
			const refusal = JSON.parse(stdout);
			expect(Object.keys(refusal).sort()).toEqual(["issues", "ok", "report", "truncated"]);
			expect(refusal.report).toMatchObject({ status: "recognized", counts: { domains: 9_873 } });
			expect(refusal.issues).toEqual([
				{
					code: "PLAN_TOO_LARGE",
					severity: "refused",
					source: "policy",
					guidance: CASBIN_PLAN_ISSUE_GUIDANCE.PLAN_TOO_LARGE,
				},
			]);
			for (const value of ["zq7", "a1x", "role:"]) expect(stdout).not.toContain(value);
			expect(readdirSync(cwd).sort()).toEqual(["model.conf", "policy.csv"]);
		}
	});

	test("usage errors exit 2, print no plan and write nothing", async () => {
		const cwd = project(INPUT);
		const emit = ["--emit-plan", "--json"];
		const typed = [...emit, "--import-id", "a", "--resource-type"];
		const importId = "--import-id must be 1 to 128 characters of [A-Za-z0-9._-]";
		const typeName = "must be a letter, then at most 127 characters of [A-Za-z0-9._-]";
		for (const [flags, message] of [
			[["--emit-plan"], "--emit-plan needs --json"],
			[
				["--emit-plan", "--import-id", "a", "--resource-type", "report"],
				"--emit-plan needs --json",
			],
			[emit, "--import-id is required"],
			[[...emit, "--resource-type", "report"], "--import-id is required"],
			[[...emit, "--import-id", "a"], "--resource-type is required"],
			[["--import-id", "a"], "--import-id needs --emit-plan"],
			[["--json", "--resource-type", "report"], "--resource-type needs --emit-plan"],
			[["--json", "--domain-type", "tenant"], "--domain-type needs --emit-plan"],
			[["--json", "--out", "plan.json"], "--out needs --emit-plan"],
			[[...emit, "--import-id", "a b", "--resource-type", "report"], importId],
			[[...emit, "--import-id", "a".repeat(129), "--resource-type", "report"], importId],
			[[...emit, "--import-id", "-h", "--resource-type", "report"], "--import-id needs a value"],
			[[...typed, "-h"], "--resource-type needs a value"],
			[[...typed, "7"], `--resource-type ${typeName}`],
			[[...typed, "constructor"], `--resource-type ${typeName}`],
			[[...typed, "r".repeat(129)], `--resource-type ${typeName}`],
			[[...typed, "report", "--domain-type", "a:b"], `--domain-type ${typeName}`],
			[[...typed, "tenant"], "--resource-type and --domain-type must be different"],
			[
				[...typed, "report", "--domain-type", "report"],
				"--resource-type and --domain-type must be different",
			],
			[[...typed, "report", "--out=-h"], "--out needs a value"],
			[["--emit-plan=yes"], "--emit-plan takes no value"],
		] as const)
			expect({ flags, result: await run([...ARGS, ...flags], { cwd }) }).toEqual({
				flags,
				result: {
					code: 2,
					stdout: "",
					stderr: `rolebook: ${message}\nRun rolebook --help for usage.\n`,
				},
			});
		expect(readdirSync(cwd).sort()).toEqual(["model.conf", "policy.csv"]);
	});

	test("accepts every type name the planner accepts, and no other", async () => {
		const cwd = project(INPUT);
		for (const name of ["a", "A.b_c-9", "r".repeat(128), "__proto__", "prototype", "é", "a b"]) {
			let planned = true;
			try {
				planCasbinImport({ model: MODEL, policy: POLICY, importId: "a", resourceType: name });
			} catch {
				planned = false;
			}
			const flags = ["--emit-plan", "--json", "--import-id", "a", "--resource-type", name];
			const { code } = await run([...ARGS, ...flags], { cwd });
			expect({ name, code }).toEqual({ name, code: planned ? 0 : 2 });
		}
	});

	test("an unreadable input leaves --out alone", async () => {
		const cwd = project({ "model.conf": MODEL });
		expect(await plan(cwd, "--out", "plan.json")).toEqual({
			code: 2,
			stdout: "",
			stderr: "rolebook: No file at policy.csv\n",
		});
		expect(existsSync(join(cwd, "plan.json"))).toBe(false);
	});

	test("the file is created exclusively, with or without O_NOFOLLOW", () => {
		const { O_CREAT, O_EXCL, O_NOFOLLOW, O_WRONLY } = constants;
		expect(createFlags()).toBe(O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW);
		expect(createFlags({})).toBe(O_WRONLY | O_CREAT | O_EXCL);
	});

	/** Runs one `writeNewFile` with some file-system calls replaced, and restores them. */
	async function writeWith(
		cwd: string,
		replace: () => { mockRestore(): void }[],
		out = "plan.json",
	): Promise<unknown> {
		const spies = replace();
		try {
			return await writeNewFile(out, cwd, "text").then(
				() => undefined,
				(error: unknown) => error,
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	}
	const failure = (message: string) => ({ code: "WRITE_FAILED", exitCode: 2, message });
	const systemError = (code: string) => Object.assign(new Error(`${code}: secret`), { code });

	test("the plan is staged in a private file next to --out, and linked once it is closed", async () => {
		const cwd = project({});
		const [open, link] = [files.open, files.link];
		const calls: unknown[] = [];
		const outcome = await writeWith(cwd, () => [
			spyOn(files, "open").mockImplementation(async (...args) => {
				const handle = await open(...args);
				const close = handle.close.bind(handle);
				handle.close = async () => {
					await close();
					calls.push("closed");
				};
				calls.push(args);
				return handle;
			}),
			spyOn(files, "link").mockImplementation(async (from, to) => {
				expect(readFileSync(from as string, "utf8")).toBe("text");
				expect(lstatSync(from as string).mode & 0o777).toBe(0o600);
				expect(existsSync(to as string)).toBe(false);
				calls.push([from, to]);
				await link(from, to);
			}),
		]);
		expect(outcome).toBeUndefined();
		const [[staging]] = calls as [[string]];
		expect(staging.slice(cwd.length + 1)).toMatch(/^\.rolebook-casbin-[0-9a-f]{24}\.tmp$/);
		expect(calls).toEqual([
			[staging, createFlags(), 0o600],
			"closed",
			[staging, join(cwd, "plan.json")],
		]);
		expect(readdirSync(cwd)).toEqual(["plan.json"]);
		expect(readFileSync(join(cwd, "plan.json"), "utf8")).toBe("text");
		expect(lstatSync(join(cwd, "plan.json"))).toMatchObject({ nlink: 1 });
	});

	test("a failed write or close leaves nothing, and never touches what is at --out", async () => {
		const open = files.open;
		for (const method of ["writeFile", "close"] as const)
			for (const taken of [false, true]) {
				const cwd = project({});
				let failed = 0;
				const outcome = await writeWith(cwd, () => [
					spyOn(files, "open").mockImplementation(async (...args) => {
						const handle = await open(...args);
						const original = handle[method].bind(handle) as () => Promise<void>;
						handle[method] = async () => {
							if (failed > 0) return original();
							failed += 1;
							if (taken) writeFileSync(join(cwd, "plan.json"), "other");
							throw new Error("ENOSPC: secret detail");
						};
						return handle;
					}),
				]);
				expect(outcome).toMatchObject(failure("Could not write plan.json"));
				expect(failed).toBe(1);
				expect(readdirSync(cwd)).toEqual(taken ? ["plan.json"] : []);
				if (taken) expect(readFileSync(join(cwd, "plan.json"), "utf8")).toBe("other");
			}
	});

	test("a failed link leaves no file, and its message says why", async () => {
		for (const [code, message] of [
			["EEXIST", "plan.json already exists; choose a new file"],
			["ELOOP", "plan.json cannot be opened because of a symbolic link loop"],
			["EPERM", "Could not create plan.json"],
			["EIO", "Could not create plan.json"],
		] as const) {
			const cwd = project({});
			const outcome = await writeWith(cwd, () => [
				spyOn(files, "link").mockImplementation(() => Promise.reject(systemError(code))),
			]);
			expect(outcome).toMatchObject(failure(message));
			expect(readdirSync(cwd)).toEqual([]);
		}
	});

	test("what appears at --out while the plan is written is kept", async () => {
		const link = files.link;
		for (const appear of [
			(path: string) => writeFileSync(path, "other"),
			(path: string) => symlinkSync("target.json", path),
			(path: string) => symlinkSync("nothing.json", path),
			(path: string) => symlinkSync("plan.json", path),
		]) {
			const cwd = project({ "target.json": "keep" });
			let before: unknown;
			const state = () => {
				const info = lstatSync(join(cwd, "plan.json"));
				return { ino: info.ino, size: info.size, symbolic: info.isSymbolicLink() };
			};
			const outcome = await writeWith(cwd, () => [
				spyOn(files, "link").mockImplementation(async (from, to) => {
					appear(to as string);
					before = state();
					await link(from, to);
				}),
			]);
			expect(outcome).toMatchObject(failure("plan.json already exists; choose a new file"));
			expect(state()).toEqual(before as never);
			expect(readdirSync(cwd).sort()).toEqual(["plan.json", "target.json"]);
			expect(readFileSync(join(cwd, "target.json"), "utf8")).toBe("keep");
		}
	});

	test("a parent directory may be a symbolic link, but not a loop", async () => {
		const cwd = project({ "real/keep": "" });
		symlinkSync("real", join(cwd, "linked"));
		symlinkSync("loop", join(cwd, "loop"));
		expect(await writeWith(cwd, () => [], "linked/plan.json")).toBeUndefined();
		expect(readdirSync(join(cwd, "real")).sort()).toEqual(["keep", "plan.json"]);
		expect(await writeWith(cwd, () => [], "loop/plan.json")).toMatchObject(
			failure("loop/plan.json cannot be opened because of a symbolic link loop"),
		);
		expect(readdirSync(cwd).sort()).toEqual(["linked", "loop", "real"]);
	});

	test("a clean-up that fails does not hide the outcome", async () => {
		const unlink = () =>
			spyOn(files, "unlink").mockImplementation(() => Promise.reject(systemError("EBUSY")));
		const cwd = project({});
		expect(await writeWith(cwd, () => [unlink()])).toBeUndefined();
		expect(readFileSync(join(cwd, "plan.json"), "utf8")).toBe("text");
		expect(await writeWith(cwd, () => [unlink()])).toMatchObject(
			failure("plan.json already exists; choose a new file"),
		);
	});

	test("a peer that only has the analyzer is MISSING_PEER", async () => {
		const { planCasbinImport: _, ...older } = await loadMigrateCasbin();
		expect(() => casbinPlanner(older)).toThrow(
			expect.objectContaining({
				code: "MISSING_PEER",
				exitCode: 2,
				message:
					"--emit-plan needs a version of @rolebook/migrate that has planCasbinImport (1.1.0 or later) in your project, next to @rolebook/cli",
			}),
		);
	});
});

describe("help", () => {
	test("migrate and each of its subcommands have help", async () => {
		for (const flag of ["--help", "-h"])
			for (const [argv, help] of [
				[["migrate"], MIGRATE_HELP],
				[["migrate", "plan"], MIGRATE_PLAN_HELP],
				[["migrate", "casbin"], CASBIN_HELP],
			] as const)
				expect(await run([...argv, flag])).toEqual({ code: 0, stdout: `${help}\n`, stderr: "" });
		expect(MIGRATE_HELP).toContain(MIGRATE_PLAN_HELP);
		expect(MIGRATE_HELP).toContain(CASBIN_HELP);
		expect(CASBIN_HELP).toContain(
			"An interrupted run or a failed cleanup can leave a file named .rolebook-casbin-<random>.tmp in that\ndirectory. It can hold plan data, so delete it when no command is running.",
		);
		expect((await run(["--help"])).stdout).toContain("\n  migrate casbin  Check a Casbin model");
	});
});

describe("migrate plan is unchanged", () => {
	const HELP =
		"Usage: rolebook migrate plan [--config rolebook.storage.json]\nPrint the descriptor migrations as SQL. Install @rolebook/sharing-postgres or @rolebook/sharing-sqlite for the selected dialect.";
	const usage = (message: string) => `rolebook: ${message}\nRun rolebook --help for usage.\n`;
	const CONFIG =
		"rolebook: Expected a storage JSON file with dialect, resources, and filename (SQLite) or expectedSchema (PostgreSQL)\n";

	test("its help and errors are the same bytes as before", async () => {
		const cwd = project({});
		const wrong = usage(HELP.replaceAll("\n", "\\u{a}"));
		for (const [argv, expected] of [
			[["plan", "--help"], { code: 0, stdout: `${HELP}\n`, stderr: "" }],
			[["plan"], { code: 2, stdout: "", stderr: CONFIG }],
			[["plan", "--config", "missing.json"], { code: 2, stdout: "", stderr: CONFIG }],
			[["plan", "--config", "casbin"], { code: 2, stdout: "", stderr: CONFIG }],
			[["plan", "--config"], { code: 2, stdout: "", stderr: usage("--config needs a value") }],
			[
				["plan", "--config", "--help"],
				{ code: 2, stdout: "", stderr: usage("--config needs a value") },
			],
			[["plan", "--model", "x"], { code: 2, stdout: "", stderr: usage("Unknown option --model") }],
			[["plan", "--json"], { code: 2, stdout: "", stderr: usage("Unknown option --json") }],
			[["plan", "casbin"], { code: 2, stdout: "", stderr: wrong }],
			[["apply"], { code: 2, stdout: "", stderr: wrong }],
			[[], { code: 2, stdout: "", stderr: wrong }],
		] as const)
			expect({ argv, result: await run(["migrate", ...argv], { cwd }) }).toEqual({
				argv,
				result: expected,
			});
	});

	test("it prints exactly the adapter's steps", async () => {
		const resource = {
			resourceType: "project",
			table: "project",
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
		};
		const cwd = project({
			"rolebook.storage.json": { dialect: "sqlite", filename: "app.db", resources: [resource] },
		});
		const { createResourceSharingMigrations } = await import("@rolebook/sharing-sqlite");
		const expected = createResourceSharingMigrations(resource as never)
			.map((step) => `-- ${step.name}\n${step.sql.trim().replace(/;?$/, ";")}`)
			.join("\n\n");
		for (const argv of [["plan"], ["--config", "rolebook.storage.json", "plan"]])
			expect(await run(["migrate", ...argv], { cwd })).toEqual({
				code: 0,
				stdout: `${expected}\n`,
				stderr: "",
			});
	});
});

describe("the @rolebook/migrate peer", () => {
	const missing = {
		code: "MISSING_PEER",
		exitCode: 2,
		message:
			"The Casbin analysis needs @rolebook/migrate 1.1.0 or later in your project, next to @rolebook/cli",
	};
	const PROBE = 'export const load = () => import("@rolebook/migrate/casbin");\n';
	const OLD = {
		"node_modules/@rolebook/migrate/package.json": {
			name: "@rolebook/migrate",
			version: "1.0.0",
			type: "module",
			exports: { ".": { import: "./index.js" } },
		},
		"node_modules/@rolebook/migrate/index.js": "export {};\n",
	};

	test("no peer, or one without the casbin entry, is MISSING_PEER on Bun and Node", async () => {
		for (const peer of [{}, OLD]) {
			const dir = project({ "package.json": { type: "module" }, "probe.mjs": PROBE, ...peer });
			const url = pathToFileURL(join(dir, "probe.mjs")).href;
			const { load } = (await import(url)) as { load: () => Promise<unknown> };
			await expect(loadMigrateCasbin(load)).rejects.toMatchObject(missing);
			// Node's own error for the same project.
			const script = `const { load } = await import(${JSON.stringify(url)});
				await load().catch(({ code, message }) => console.log(JSON.stringify({ code, message })));`;
			const error = JSON.parse(
				execFileSync("node", ["--input-type=module", "-e", script], { encoding: "utf8" }),
			);
			expect(error.code).toBe(
				peer === OLD ? "ERR_PACKAGE_PATH_NOT_EXPORTED" : "ERR_MODULE_NOT_FOUND",
			);
			await expect(loadMigrateCasbin(() => Promise.reject(error))).rejects.toMatchObject(missing);
		}
	});

	test("any other failure is PEER_FAILED, without the loader's text", async () => {
		for (const error of [
			undefined,
			new Error("secret detail"),
			{ code: "ERR_MODULE_NOT_FOUND", message: "Cannot find package 'other'" },
			{ code: "ERR_PACKAGE_PATH_NOT_EXPORTED", message: "Package subpath './other'" },
		])
			await expect(loadMigrateCasbin(() => Promise.reject(error))).rejects.toMatchObject({
				code: "PEER_FAILED",
				message: "The installed @rolebook/migrate package could not be loaded",
			});
	});
});
