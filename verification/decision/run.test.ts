import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Exec, parseModel, run, runDirectory, spawnExec } from "./run";

// The closed list, by kind, kept here so that dropping an entry and its file together still fails.
const NAMES = {
	claim: [
		"domain.valid not.table all.base all.step all.final any.base any.step any.final",
		"none.base none.step none.final result.valid rules.base rules.step rules.scan",
		"rules.result-valid rules.default-deny rules.unknown-no-grant rules.deny-monotone",
		"subst.all subst.any subst.none subst.not subst.rule",
	]
		.join(" ")
		.split(" "),
	witness: ["witness.allowed", "witness.explicit-deny", "witness.not-granted"],
	control: ["control.rup"],
	mutant: ["mutant.unknown-false", "mutant.unknown-allow", "mutant.allow-despite-deny"],
};
const RESPONSES = { claim: "sat unsat", witness: "sat", control: "unsat", mutant: "sat" };

type Entry = { name: string; file: string; kind: string; expect: string[]; inputs?: string[] };
type Pin = { archive: string; archiveSha256: string; executableSha256: string };
type Manifest = {
	solver: { versionText: string; platforms: Record<string, Pin> };
	obligations: Entry[];
};

const sources = import.meta.dir;
const committed = JSON.parse(readFileSync(join(sources, "manifest.json"), "utf8")) as Manifest;
const smt = (file: string) => readFileSync(join(sources, "smt", file), "utf8");
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const flipFirstDigit = (digest: string) => (digest[0] === "0" ? "1" : "0") + digest.slice(1);
const get = <T>(value: T | undefined): T => {
	if (value === undefined) throw new Error("missing");
	return value;
};

/** An evaluator for the propositional subset, so files are also decided by plain enumeration. */
type Expr = string | Expr[];
type Definition = { parameters: string[]; body: Expr };

function parseSmt(text: string): Expr[] {
	const root: Expr[] = [];
	const stack: Expr[][] = [root];
	for (const token of text.replace(/;.*/g, "").match(/[()]|[^\s()]+/g) ?? []) {
		if (token === "(") {
			const list: Expr[] = [];
			get(stack.at(-1)).push(list);
			stack.push(list);
		} else if (token === ")") stack.pop();
		else get(stack.at(-1)).push(token);
	}
	if (stack.length !== 1) throw new Error("unbalanced parentheses");
	return root;
}

function evaluate(
	expr: Expr,
	values: Readonly<Record<string, boolean>>,
	definitions: ReadonlyMap<string, Definition>,
): boolean {
	const [head, ...rest] = typeof expr === "string" ? [expr] : expr;
	if (typeof head !== "string") throw new Error("expected an operator");
	if (typeof expr === "string" && Object.hasOwn(values, head)) return get(values[head]);
	const args = rest.map((argument) => evaluate(argument, values, definitions));
	const [a, b, c] = args;
	switch (head) {
		case "true":
			return true;
		case "false":
			return false;
		case "not":
			return !get(a);
		case "and":
			return args.every(Boolean);
		case "or":
			return args.some(Boolean);
		case "=>":
			return !get(a) || get(b);
		case "=":
			return get(a) === get(b);
		case "ite":
			return get(a) ? get(b) : get(c);
	}
	const { parameters, body } = get(definitions.get(head));
	const local = { ...values };
	for (const [index, parameter] of parameters.entries()) local[parameter] = get(args[index]);
	return evaluate(body, local, definitions);
}

/** The answers to a file's check-sat commands, or an error for any command outside the subset. */
function enumerate(text: string) {
	const constants: string[] = [];
	const definitions = new Map<string, Definition>();
	const assertions: Expr[] = [];
	const answers: string[] = [];
	for (const [command, ...args] of parseSmt(text) as Expr[][]) {
		if (command === "declare-const") constants.push(args[0] as string);
		else if (command === "define-fun")
			definitions.set(args[0] as string, {
				parameters: (args[1] as string[][]).map((parameter) => get(parameter[0])),
				body: get(args[3]),
			});
		else if (command === "assert") assertions.push(get(args[0]));
		else if (command === "check-sat") {
			const satisfiable = Array.from({ length: 2 ** constants.length }, (_, row) =>
				Object.fromEntries(constants.map((name, index) => [name, (row & (1 << index)) !== 0])),
			).some((values) => assertions.every((expr) => evaluate(expr, values, definitions)));
			answers.push(satisfiable ? "sat" : "unsat");
		} else if (command !== "set-logic" || args[0] !== "QF_UF")
			throw new Error(`unexpected command ${String(command)}`);
	}
	return { answers, constants, definitions };
}

describe("committed obligations", () => {
	test("the manifest is the closed list with the expected responses", () => {
		const expected = Object.entries(NAMES).flatMap(([kind, names]) =>
			names.map((name) => `${name} ${kind} ${RESPONSES[kind as keyof typeof RESPONSES]}`),
		);
		expect(expected).toHaveLength(31);
		expect(
			committed.obligations.map(({ name, kind, expect: e }) => `${name} ${kind} ${e.join(" ")}`),
		).toEqual(expected);
	});

	test("enumerating every assignment gives each file's expected responses", () => {
		for (const { name, file, expect: expected, inputs } of committed.obligations) {
			const { answers, constants } = enumerate(smt(file));
			expect(`${name}: ${answers.join(" ")}`).toBe(`${name}: ${expected.join(" ")}`);
			if (inputs) expect(inputs).toEqual(constants);
		}
	});

	test("every table definition in every file holds exactly the specified cells", () => {
		// Rows and columns in the order F, U, T.
		const tables = { all: "FFFFUUFUT", any: "FUTUUTTTT", none: "TUFUUFFFF", not: "TUF" };
		const bits = { F: [false, true], U: [false, false], T: [true, false] } as const;
		let checked = 0;
		for (const { file } of committed.obligations) {
			const { definitions } = enumerate(smt(file));
			for (const [table, cells] of Object.entries(tables)) {
				if (!definitions.has(`${table}_t`)) continue;
				checked++;
				const operands =
					table === "not"
						? [..."FUT"].map((x) => [x])
						: [..."FUT"].flatMap((x) => [..."FUT"].map((y) => [x, y]));
				const actual = operands.map((operand) => {
					const args = operand.flatMap((x) => bits[x as "F" | "U" | "T"].map(String));
					const [t, f] = ["t", "f"].map((bit) =>
						evaluate([`${table}_${bit}`, ...args], {}, definitions),
					);
					return t && f ? "?" : t ? "T" : f ? "F" : "U";
				});
				expect(`${file} ${table} ${actual.join("")}`).toBe(`${file} ${table} ${cells}`);
			}
		}
		expect(checked).toBe(23);
	});

	test("a wrong table cell, loop step, rule match or fixedness premise is detected", () => {
		const answersAfter = (file: string, from: string, to: string) => {
			const text = smt(file);
			expect(text.split(from)).toHaveLength(2);
			return enumerate(text.replace(from, to)).answers.join(" ");
		};
		expect(answersAfter("all.step.smt2", "(and at bf)))", "false))")).toBe("sat sat");
		expect(answersAfter("any.step.smt2", "(or stop ct)", "(or stop cf)")).toBe("sat sat");
		expect(answersAfter("rules.scan.smt2", "(and isDeny (not vt) (not vf))", "false")).toBe(
			"sat sat",
		);
		expect(answersAfter("subst.rule.smt2", "(assert (= xf kf))", "")).toBe("sat sat");
		// An unsatisfiable setup would make every claim look proved, so its first answer must fail.
		expect(
			answersAfter(
				"rules.step.smt2",
				"(check-sat)\n(assert (not (and\n",
				"(assert false)\n(check-sat)\n(assert (not (and\n",
			),
		).toBe("unsat unsat");
	});
});

const platform = `${process.platform}-${process.arch}`;
const PROOF = "(proofs +tseitin 3 +rup 2)";
const MODELS: Record<string, string> = {
	"mutant.unknown-false": "((stop false)\n (seen false)\n (ct false)\n (cf false))",
	"mutant.unknown-allow":
		"((deny false)\n (allow false)\n (isDeny false)\n (vt false)\n (vf false))",
	"mutant.allow-despite-deny":
		"((deny true)\n (allow false)\n (isDeny false)\n (vt true)\n (vf false))",
};
type Reply = Partial<Awaited<ReturnType<Exec>>>;
type Mode = "version" | "checked" | "plain" | "model";

/** A solver that answers correctly, except where `change` replaces part of one reply. */
function fakeSolver(change: (mode: Mode, name: string) => Reply | undefined = () => undefined) {
	const calls: { mode: Mode; name: string; cmd: readonly string[]; ms: number }[] = [];
	const exec: Exec = async (cmd, stdin, ms) => {
		const args = cmd.slice(1);
		const mode: Mode =
			args[0] === "-version"
				? "version"
				: stdin !== undefined
					? "model"
					: args.length === 4
						? "checked"
						: "plain";
		const entry = committed.obligations.find(({ file }) =>
			stdin === undefined ? args.at(-1)?.endsWith(`/smt/${file}`) : stdin.startsWith(smt(file)),
		);
		const name = entry?.name ?? "";
		calls.push({ mode, name, cmd, ms });
		const answers = entry?.expect.join("\n") ?? "";
		const stdout = {
			version: committed.solver.versionText,
			checked: `${answers}\n${PROOF}`,
			plain: answers,
			model: `sat\n${MODELS[name]}`,
		}[mode];
		const reply = change(mode, name);
		return { exitCode: 0, stdout: `${stdout}\n`, stderr: "", timedOut: false, ...reply };
	};
	return { exec, calls };
}

describe("runner", () => {
	let directory = "";
	let solver = "";
	let manifest: Manifest;
	let logged: Mock<typeof console.log>;
	let failed: Mock<typeof console.error>;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "rolebook-decision-"));
		cpSync(join(sources, "smt"), join(directory, "smt"), { recursive: true });
		solver = join(directory, "fake-z3");
		writeFileSync(solver, "not a solver\n");
		manifest = structuredClone(committed);
		manifest.solver.platforms = {
			[platform]: { archive: "", archiveSha256: "", executableSha256: sha256(solver) },
		};
		logged = spyOn(console, "log").mockImplementation(() => {});
		failed = spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		logged.mockRestore();
		failed.mockRestore();
		rmSync(directory, { recursive: true, force: true });
	});

	const errors = () => failed.mock.calls.join("\n");
	const runFixture = (exec: Exec) => {
		writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
		return runDirectory(directory, { ROLEBOOK_Z3: solver }, exec);
	};

	test("a correct solver passes all 31 obligations in both runs and replays three mutants", async () => {
		const { exec, calls } = fakeSolver();
		expect(await runFixture(exec)).toBe(0);
		const output = logged.mock.calls.join("\n");
		expect(output).toContain("31 of 31 obligations passed, 3 mutants replayed");
		expect(output).toContain("replay: Core EXPLICIT_DENY, mutant ALLOWED");
		expect(output).toContain("replay: Core NOT_GRANTED, mutant ALLOWED");
		expect(calls.map(({ mode }) => mode).filter((mode) => mode === "checked")).toHaveLength(31);
		expect(calls.map(({ mode }) => mode).filter((mode) => mode === "plain")).toHaveLength(31);
		// Only the satisfiable mutants are ever asked for a model.
		expect(calls.filter(({ mode }) => mode === "model").map(({ name }) => name)).toEqual(
			NAMES.mutant,
		);
		expect(new Set(calls.map(({ ms }) => ms))).toEqual(new Set([30_000]));
		expect(calls[1]?.cmd.slice(1, 4)).toEqual([
			"sat.smt=true",
			"sat.smt.proof.check=true",
			"-smt2",
		]);
	});

	test("a missing or relative ROLEBOOK_Z3 is unrun, with no PATH fallback", async () => {
		const { exec, calls } = fakeSolver();
		for (const env of [{}, { ROLEBOOK_Z3: "" }, { ROLEBOOK_Z3: "z3" }, { ROLEBOOK_Z3: "./z3" }])
			expect(await run({ ...env, PATH: process.env.PATH }, exec)).toBe(2);
		expect(errors()).toContain("UNRUN_NO_SOLVER");
		expect(calls).toEqual([]);
	});

	test("a platform without a pin is unrun", async () => {
		manifest.solver.platforms = {};
		const { exec, calls } = fakeSolver();
		expect(await runFixture(exec)).toBe(2);
		expect(errors()).toContain("UNRUN_NO_PIN");
		expect(calls).toEqual([]);
	});

	test("a changed executable, a changed pin or a missing executable fails before any process", async () => {
		const { exec, calls } = fakeSolver();
		const pin = get(manifest.solver.platforms[platform]);
		pin.executableSha256 = flipFirstDigit(pin.executableSha256);
		expect(await runFixture(exec)).toBe(1);
		pin.executableSha256 = sha256(solver);
		writeFileSync(solver, "not a solver.\n");
		expect(await runFixture(exec)).toBe(1);
		expect(errors().match(/it was not run/g)).toHaveLength(2);
		rmSync(solver);
		expect(await runFixture(exec)).toBe(1);
		expect(calls).toEqual([]);
	});

	test("an incomplete, duplicated or uncovered manifest fails before any process", async () => {
		const { exec, calls } = fakeSolver();
		const expectFault = async (change: () => void, message: string) => {
			const saved = structuredClone(manifest);
			change();
			failed.mockClear();
			expect(await runFixture(exec)).toBe(1);
			expect(errors()).toContain(message);
			manifest = saved;
		};
		const list = () => manifest.obligations;
		await expectFault(() => list().splice(0), "lists no obligations");
		await expectFault(() => list().push(get(list()[0])), "lists domain.valid twice");
		await expectFault(() => list().shift(), "unlisted files: domain.valid.smt2");
		await expectFault(() => list().pop(), "does not list mutant.allow-despite-deny");
		await expectFault(() => {
			get(list()[0]).expect = ["sat"];
		}, "wrong expected responses");
		await expectFault(() => {
			get(list()[0]).file = "all.step.smt2";
		}, "must use the file domain.valid.smt2");
		await expectFault(() => {
			delete get(list()[0]).inputs;
		}, "names no inputs");
		await expectFault(
			() => rmSync(join(directory, "smt/all.step.smt2")),
			"the listed file all.step.smt2 is missing",
		);
		expect(calls).toEqual([]);
	});

	test("any other version text fails before the first obligation", async () => {
		for (const stdout of ["Z3 version 5.3.3 - 64 bit\n", "Z3 version 5.5.0 - 64 bit\n", "", "\n"]) {
			const { exec, calls } = fakeSolver((mode) => (mode === "version" ? { stdout } : undefined));
			expect(await runFixture(exec)).toBe(1);
			expect(calls).toHaveLength(1);
		}
		const { exec } = fakeSolver((mode) => (mode === "version" ? { exitCode: 1 } : undefined));
		expect(await runFixture(exec)).toBe(1);
	});

	const badReplies: [string, Reply][] = [
		["timeout", { exitCode: null, stdout: "", timedOut: true }],
		["timeout reported by the solver", { stdout: "timeout\n" }],
		["unknown", { stdout: "sat\nunknown\n" }],
		["unsupported on exit 0", { stdout: "unsupported\nsat\nunsat\n" }],
		["a missing response", { stdout: "sat\n" }],
		["no output", { stdout: "" }],
		["an extra response", { stdout: "sat\nunsat\nunsat\n" }],
		["a blank line", { stdout: "sat\n\nunsat\n" }],
		["a malformed statistics line", { stdout: "sat\nunsat\n(proofs +other 1)\n" }],
		["statistics with trailing text", { stdout: `sat\nunsat\n${PROOF} x\n` }],
		["reordered responses", { stdout: "unsat\nsat\n" }],
		["an unsatisfiable setup", { stdout: "unsat\nunsat\n" }],
		["a warning on stderr", { stderr: "WARNING: x\n" }],
		["an unknown option", { exitCode: 110, stdout: "", stderr: "ERROR: unknown parameter\n" }],
		["a missing file", { exitCode: 108, stdout: "", stderr: '(error "failed to open file")\n' }],
		["a solver error", { exitCode: 1, stdout: 'sat\nunsat\n(error "model is not available")\n' }],
	];
	test.each(badReplies)("%s fails either run without a model request", async (_name, reply) => {
		for (const failing of ["checked", "plain"] as const) {
			const { exec, calls } = fakeSolver((mode, name) =>
				mode === failing && name === "all.step" ? reply : undefined,
			);
			failed.mockClear();
			expect(await runFixture(exec)).toBe(1);
			expect(errors()).toContain("FAIL all.step");
			expect(logged.mock.calls.join("\n")).toContain("30 of 31 obligations passed");
			expect(calls.some(({ mode, name }) => mode === "model" && name === "all.step")).toBe(false);
		}
	});

	test("statistics lines are refused in the plain run", async () => {
		const { exec } = fakeSolver((mode, name) =>
			mode === "plain" && name === "all.step" ? { stdout: `sat\nunsat\n${PROOF}\n` } : undefined,
		);
		expect(await runFixture(exec)).toBe(1);
	});

	test("the control must end with a verified RUP step", async () => {
		for (const statistics of [
			"",
			"(proofs +tseitin 9)\n",
			"(proofs +rup 0)\n",
			`${PROOF}\n(proofs +tseitin 9)\n`,
		]) {
			const { exec } = fakeSolver((mode, name) =>
				mode === "checked" && name === "control.rup"
					? { stdout: `unsat\n${statistics}` }
					: undefined,
			);
			failed.mockClear();
			expect(await runFixture(exec)).toBe(1);
			expect(errors()).toContain("verified no RUP step");
		}
	});

	test("a counterexample to a claim is saved with its model and fails", async () => {
		const { exec, calls } = fakeSolver((mode, name) => {
			if (name !== "all.step") return undefined;
			if (mode === "model")
				return { stdout: "sat\nsat\n((stop true)\n (seen false) (ct false)\n (cf true))\n" };
			return { stdout: "sat\nsat\n" };
		});
		expect(await runFixture(exec)).toBe(1);
		const saved = get(errors().match(/counterexample saved in (\S+)/)?.[1]);
		try {
			expect(readFileSync(join(saved, "all.step.smt2"), "utf8")).toBe(smt("all.step.smt2"));
			expect(JSON.parse(readFileSync(join(saved, "all.step.model.json"), "utf8"))).toEqual({
				stop: true,
				seen: false,
				ct: false,
				cf: true,
			});
		} finally {
			rmSync(saved, { recursive: true, force: true });
		}
		expect(calls.filter(({ mode, name }) => mode === "model" && name === "all.step")).toHaveLength(
			1,
		);
	});

	test("a mutant without a counterexample is not asked for a model and fails", async () => {
		const { exec, calls } = fakeSolver((mode, name) =>
			name === "mutant.unknown-allow" && mode !== "model" ? { stdout: "unsat\n" } : undefined,
		);
		expect(await runFixture(exec)).toBe(1);
		expect(calls.filter(({ mode }) => mode === "model")).toHaveLength(2);
	});

	test("a mutant model that is incomplete, invalid or not separating fails", async () => {
		const model = (text: string) => `sat\n${text}\n`;
		const rules = (deny: boolean, isDeny: boolean, vt: boolean, vf: boolean) =>
			model(`((deny ${deny}) (allow false) (isDeny ${isDeny}) (vt ${vt}) (vf ${vf}))`);
		for (const [stdout, message] of [
			[model("((deny false) (allow false))"), "does not bind isDeny"],
			["sat\n", "unexpected answer"],
			["unsat\n(error)\n", "unexpected answer"],
			[rules(false, false, true, true), "both bits"],
			[rules(false, true, true, false), "does not separate the mutant"],
			[rules(true, false, false, false), "does not separate the mutant"],
		] as const) {
			const { exec } = fakeSolver((mode, name) =>
				mode === "model" && name === "mutant.unknown-allow" ? { stdout } : undefined,
			);
			failed.mockClear();
			expect(await runFixture(exec)).toBe(1);
			expect(errors()).toContain(message);
		}
	});

	test("a model binds every requested name exactly once and nothing else", () => {
		expect({ ...parseModel("((a true)\n (b\n  false))\n", ["a", "b"]) }).toEqual({
			a: true,
			b: false,
		});
		for (const text of [
			"((a true))",
			"((a true) (b false) (c true))",
			"((a true) (a true) (b false))",
			"((a true) (b 1))",
			"((a true) (b false)) sat",
			"((a true) (b false)",
			"(error)",
			"",
		])
			expect(() => parseModel(text, ["a", "b"])).toThrow();
	});
});

describe("process adapter", () => {
	const script = (code: string, stdin?: string, ms = 20_000) =>
		spawnExec([process.execPath, "-e", code], stdin, ms);

	test("passes standard input and reports both streams and the exit code", async () => {
		const code =
			"process.stdout.write(await Bun.stdin.text()); console.error('e'); process.exit(7)";
		expect(await script(code, "input")).toEqual({
			exitCode: 7,
			stdout: "input",
			stderr: "e\n",
			timedOut: false,
		});
	}, 30_000);

	test("kills a process at the deadline", async () => {
		const result = await script("await Bun.sleep(60_000)", undefined, 500);
		expect(result).toMatchObject({ exitCode: null, timedOut: true });
	}, 30_000);

	test("ends a process that writes more than 1 MiB to either stream", async () => {
		for (const stream of ["stdout", "stderr"]) {
			const code = `for (;;) await Bun.write(Bun.${stream}, "x".repeat(65536))`;
			const result = await script(code);
			expect(result).toMatchObject({ exitCode: null, timedOut: false });
			expect(result.stderr).toContain("output exceeded");
			expect(result.stdout.length).toBeLessThanOrEqual(1024 * 1024);
		}
	}, 60_000);
});

const pinned = ["linux-x64", "darwin-arm64"].includes(platform);
describe("provisioning", () => {
	test("the Linux x64 pins are the reviewed release hashes", () => {
		expect(committed.solver.platforms["linux-x64"]).toEqual({
			archive: "z3-5.3.3-x64-glibc-2.39",
			archiveSha256: "d56f60b06f432f33de5810f7f1a384a339131f361e2d54d08ea83eea14326880",
			executableSha256: "fcd0ca765d1c0b4eac776f442ec0f10294b9a6416be91fad4e52fa19012c8d01",
		});
	});

	// A small archive with the release layout stands in for the download; nothing here is executed.
	test.if(pinned)(
		"a changed byte in either digest stops before the path is printed",
		() => {
			const root = mkdtempSync(join(tmpdir(), "rolebook-provision-"));
			try {
				const archive = "z3-fixture";
				mkdirSync(join(root, archive, "bin"), { recursive: true });
				writeFileSync(join(root, archive, "bin/z3"), "not a solver\n");
				expect(
					Bun.spawnSync(["zip", "-qr", `${archive}.zip`, archive], { cwd: root }).exitCode,
				).toBe(0);
				copyFileSync(join(sources, "provision.sh"), join(root, "provision.sh"));
				const pin = {
					archive,
					archiveSha256: sha256(join(root, `${archive}.zip`)),
					executableSha256: sha256(join(root, archive, "bin/z3")),
				};
				const provision = (changed: Partial<Pin>) => {
					const out = join(root, "out");
					rmSync(out, { recursive: true, force: true });
					mkdirSync(out);
					copyFileSync(join(root, `${archive}.zip`), join(out, `${archive}.zip`));
					const platforms = { [platform]: { ...pin, ...changed } };
					writeFileSync(
						join(root, "manifest.json"),
						JSON.stringify({ solver: { release: "http://127.0.0.1:1", platforms } }),
					);
					const result = Bun.spawnSync(["sh", join(root, "provision.sh"), out]);
					return {
						exitCode: result.exitCode,
						stdout: result.stdout.toString(),
						stderr: result.stderr.toString(),
						left: readdirSync(out),
					};
				};
				const passed = provision({});
				expect(passed.exitCode).toBe(0);
				expect(existsSync(passed.stdout.trim())).toBe(true);

				const archiveFault = provision({ archiveSha256: flipFirstDigit(pin.archiveSha256) });
				expect(archiveFault).toMatchObject({ exitCode: 1, stdout: "", left: [] });
				expect(archiveFault.stderr).toContain("it was not extracted");

				const executableFault = provision({
					executableSha256: flipFirstDigit(pin.executableSha256),
				});
				expect(executableFault).toMatchObject({
					exitCode: 1,
					stdout: "",
					left: [`${archive}.zip`],
				});
				expect(executableFault.stderr).toContain("it was not run");

				for (const malformed of [{ archiveSha256: "" }, { executableSha256: "abc" }])
					expect(provision(malformed)).toMatchObject({ exitCode: 1, stdout: "" });
				expect(provision({ archive: "z3-other" })).toMatchObject({ exitCode: 1, stdout: "" });
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		60_000,
	);
});

describe("CI workflow", () => {
	type Job = {
		needs?: string[];
		if?: string;
		steps: { name?: string; run?: string; if?: string; env?: Record<string, string> }[];
	};
	const { jobs } = Bun.YAML.parse(
		readFileSync(join(sources, "../../.github/workflows/ci.yml"), "utf8"),
	) as { jobs: Record<string, Job> };

	test("the proof job has no condition and proves with the provisioned solver", () => {
		const job = get(jobs["verify-decision"]);
		expect(job.needs).toBeUndefined();
		expect(job.if).toBeUndefined();
		expect(job.steps.every((step) => step.if === undefined)).toBe(true);
		expect(job.steps.map((step) => step.run ?? "").join("\n")).toMatch(
			/RUNNER_ARCH[^]*provision\.sh[^]*bun test verification\/decision\/run\.test\.ts[^]*bun verification\/decision\/run\.ts/,
		);
	});

	test("the platform check refuses any runner the archive was not built for", () => {
		const check = get(get(jobs["verify-decision"]).steps[0]?.run);
		const root = mkdtempSync(join(tmpdir(), "rolebook-runner-"));
		try {
			const passes = (os: string, arch: string, glibc: string) => {
				writeFileSync(join(root, "getconf"), `#!/bin/sh\necho "${glibc}"\n`, { mode: 0o755 });
				const env = { PATH: `${root}:${process.env.PATH}`, RUNNER_OS: os, RUNNER_ARCH: arch };
				return Bun.spawnSync(["bash", "-e", "-c", check], { env }).exitCode === 0;
			};
			expect(passes("Linux", "X64", "glibc 2.39")).toBe(true);
			expect(passes("Linux", "X64", "glibc 2.41")).toBe(true);
			expect(passes("Linux", "X64", "glibc 2.35")).toBe(false);
			expect(passes("Linux", "X64", "")).toBe(false);
			expect(passes("Linux", "ARM64", "glibc 2.39")).toBe(false);
			expect(passes("macOS", "X64", "glibc 2.39")).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("the gate requires the proof job to succeed even when other jobs may skip", () => {
		const gate = get(jobs["ci-ok"]);
		expect(gate.needs).toContain("verify-decision");
		const step = get(gate.steps[0]);
		expect(step.env?.DECISION_RESULT).toBe(`\${{ needs.verify-decision.result }}`);
		const passes = (results: string[], decision: string) =>
			Bun.spawnSync(["bash", "-e", "-c", get(step.run)], {
				env: {
					PATH: process.env.PATH,
					RESULTS_JSON: JSON.stringify(results),
					DECISION_RESULT: decision,
				},
			}).exitCode === 0;
		expect(passes(["success", "skipped", "success"], "success")).toBe(true);
		for (const decision of ["skipped", "failure", "cancelled", ""])
			expect(passes(["success", "skipped", decision], decision)).toBe(false);
		expect(passes(["success", "skipped"], "skipped")).toBe(false);
		expect(passes(["failure", "success"], "success")).toBe(false);
	}, 30_000);
});
