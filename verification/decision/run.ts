/**
 * Runs every solver obligation in manifest.json with the pinned Z3 executable named by ROLEBOOK_Z3.
 * Exit code 0 means every obligation passed, 1 a failure and 2 that the proof did not run.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	createAuthorizer,
	definePolicy,
	trustedResource,
	type DecisionCode,
	type PolicyCondition,
} from "../../src/index";

type Verdict = "sat" | "unsat";
type Kind = "claim" | "witness" | "control" | "mutant";
type Obligation = Readonly<{
	name: string;
	file: string;
	kind: Kind;
	expect: readonly Verdict[];
	inputs?: readonly string[];
}>;
type PlatformPin = Readonly<{ archive: string; archiveSha256: string; executableSha256: string }>;
type Manifest = Readonly<{
	solver: Readonly<{
		version: string;
		versionText: string;
		release: string;
		platforms: Readonly<Record<string, PlatformPin>>;
	}>;
	obligations: readonly Obligation[];
}>;
type ExecResult = Readonly<{
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}>;
export type Exec = (
	cmd: readonly string[],
	stdin: string | undefined,
	ms: number,
) => Promise<ExecResult>;
type Model = Readonly<Record<string, boolean>>;
type Row = Readonly<{
	name: string;
	checked: "pass" | "fail";
	plain: "pass" | "fail";
	model?: Model;
	reason?: string;
}>;

const DEADLINE_MS = 30_000;
const STREAM_LIMIT = 1024 * 1024;
const SELF_CHECK = ["sat.smt=true", "sat.smt.proof.check=true"];
const PROOF_LINE = /^\(proofs(?: \+(?:tseitin|rup) [0-9]+)+\)$/;
const EXPECT: Readonly<Record<Kind, readonly Verdict[]>> = {
	claim: ["sat", "unsat"],
	witness: ["sat"],
	control: ["unsat"],
	mutant: ["sat"],
};
const RUP_CONTROL = "control.rup";
/** The complete proof. A manifest that lists less, more or another kind is refused before any run. */
const REQUIRED: Readonly<Record<string, Kind>> = {
	"domain.valid": "claim",
	"not.table": "claim",
	"all.base": "claim",
	"all.step": "claim",
	"all.final": "claim",
	"any.base": "claim",
	"any.step": "claim",
	"any.final": "claim",
	"none.base": "claim",
	"none.step": "claim",
	"none.final": "claim",
	"result.valid": "claim",
	"rules.base": "claim",
	"rules.step": "claim",
	"rules.scan": "claim",
	"rules.result-valid": "claim",
	"rules.default-deny": "claim",
	"rules.unknown-no-grant": "claim",
	"rules.deny-monotone": "claim",
	"subst.all": "claim",
	"subst.any": "claim",
	"subst.none": "claim",
	"subst.not": "claim",
	"subst.rule": "claim",
	"witness.allowed": "witness",
	"witness.explicit-deny": "witness",
	"witness.not-granted": "witness",
	[RUP_CONTROL]: "control",
	"mutant.unknown-false": "mutant",
	"mutant.unknown-allow": "mutant",
	"mutant.allow-despite-deny": "mutant",
};
const REQUIRED_REPLAYS = 3;

const sameLines = (a: readonly string[], b: readonly string[]): boolean =>
	JSON.stringify(a) === JSON.stringify(b);

// The synthetic fixture. A true, a false and an unknown condition, by table letter.
type Value = "T" | "F" | "U";
const LEAF: Readonly<Record<Value, PolicyCondition>> = {
	T: { fact: "resource.flag", operator: "equals", value: true },
	F: { fact: "resource.off", operator: "equals", value: true },
	U: { fact: "context.active", operator: "equals", value: true },
};
type Rule = Readonly<{ effect: "allow" | "deny"; where?: PolicyCondition }>;

function coreDecision(rules: readonly Rule[]): DecisionCode {
	const subject = { type: "user", id: "u1" } as const;
	const ref = { type: "document", id: "d1" } as const;
	const policy = definePolicy({
		resources: { document: { actions: ["read"] } },
		roles: {
			reader: {
				scope: "document",
				rules: rules.map((rule) => ({ ...rule, permission: "document:read" as const })),
			},
		},
	});
	return createAuthorizer(policy)
		.bind({
			subject,
			assignments: [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }],
			context: {},
		})
		.check({
			permission: "document:read",
			resource: trustedResource(ref, [], { flag: true, off: false }),
		}).code;
}

type Replay = Readonly<{ core: DecisionCode; expected: DecisionCode; mutant: DecisionCode }>;

const bit = (model: Model, name: string): boolean => {
	const value = model[name];
	if (value === undefined) throw new Error(`the model has no ${name}`);
	return value;
};
const valueOf = (isTrue: boolean, isFalse: boolean): Value => {
	if (isTrue && isFalse) throw new Error("the model sets both bits of one value");
	return isTrue ? "T" : isFalse ? "F" : "U";
};

/** Children that bring the "all" loop to the state, then the child, then the fixture's true flag. */
function replayUnknownFalse(model: Model): Replay {
	const children: Value[] = [];
	if (bit(model, "seen")) children.push("U");
	if (bit(model, "stop")) children.push("F");
	children.push(valueOf(bit(model, "ct"), bit(model, "cf")), "T");
	const denies = !children.includes("F");
	return {
		core: coreDecision([
			{ effect: "deny", where: { all: children.map((child) => LEAF[child]) } },
			{ effect: "allow" },
		]),
		expected: denies ? "EXPLICIT_DENY" : "ALLOWED",
		mutant: denies && !children.includes("U") ? "EXPLICIT_DENY" : "ALLOWED",
	};
}

/** Rules that bring the accumulated bits to the state, then the rule under test. */
function replayRules(model: Model, unknownAllowMatches: boolean, allowWins: boolean): Replay {
	const rules: { effect: "allow" | "deny"; value: Value }[] = [];
	if (bit(model, "deny")) rules.push({ effect: "deny", value: "T" });
	if (bit(model, "allow")) rules.push({ effect: "allow", value: "T" });
	rules.push({
		effect: bit(model, "isDeny") ? "deny" : "allow",
		value: valueOf(bit(model, "vt"), bit(model, "vf")),
	});
	const denied = rules.some((rule) => rule.effect === "deny" && rule.value !== "F");
	const allows = (values: string) =>
		rules.some((rule) => rule.effect === "allow" && values.includes(rule.value));
	const decide = (allowed: boolean, allowFirst: boolean): DecisionCode => {
		if (denied && !(allowFirst && allowed)) return "EXPLICIT_DENY";
		return allowed ? "ALLOWED" : "NOT_GRANTED";
	};
	return {
		core: coreDecision(rules.map((rule) => ({ effect: rule.effect, where: LEAF[rule.value] }))),
		expected: decide(allows("T"), false),
		mutant: decide(allows(unknownAllowMatches ? "TU" : "T"), allowWins),
	};
}

const REPLAYS: Readonly<Record<string, (model: Model) => Replay>> = {
	"mutant.unknown-false": replayUnknownFalse,
	"mutant.unknown-allow": (model) => replayRules(model, true, false),
	"mutant.allow-despite-deny": (model) => replayRules(model, false, true),
};

function loadManifest(directory: string): Manifest {
	const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as Manifest;
	const { obligations } = manifest;
	if (!(obligations?.length > 0)) throw new Error("the manifest lists no obligations");
	const names = new Set<string>();
	for (const { name, file, kind, expect, inputs } of obligations) {
		if (names.has(name)) throw new Error(`the manifest lists ${name} twice`);
		names.add(name);
		if (file !== `${name}.smt2`) throw new Error(`${name} must use the file ${name}.smt2`);
		const required = Object.hasOwn(REQUIRED, name) ? REQUIRED[name] : undefined;
		if (!required) throw new Error(`${name} is not a required obligation`);
		if (kind !== required) throw new Error(`${name} must have the kind ${required}`);
		if (!sameLines(expect, EXPECT[required]))
			throw new Error(`${name} has the wrong expected responses for its kind`);
		if (kind !== "control" && (!inputs || inputs.length === 0))
			throw new Error(`${name} names no inputs`);
	}
	for (const name of Object.keys(REQUIRED))
		if (!names.has(name)) throw new Error(`the manifest does not list ${name}`);
	const files = new Set(readdirSync(join(directory, "smt")));
	for (const { file } of obligations)
		if (!files.delete(file)) throw new Error(`the listed file ${file} is missing`);
	if (files.size > 0) throw new Error(`smt/ has unlisted files: ${[...files].sort().join(", ")}`);
	return manifest;
}

/** Why a process result cannot be read as solver output, or `undefined` when it can. */
function processFault(result: ExecResult): string | undefined {
	if (result.timedOut) return "timed out";
	if (result.exitCode !== 0) return `exit code ${result.exitCode}: ${firstLine(result)}`;
	if (result.stderr !== "") return `wrote to stderr: ${firstLine(result)}`;
	return undefined;
}

const firstLine = ({ stdout, stderr }: ExecResult): string =>
	JSON.stringify((stderr.trim() || stdout.trim()).split("\n")[0]?.slice(0, 200) ?? "");

const showLines = (lines: readonly string[]): string => JSON.stringify(lines).slice(0, 200);

function outputLines(stdout: string): string[] {
	const lines = stdout.split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

/** `processFault`: the process itself failed, so its output is not an answer. */
type Verdicts = Readonly<{
	verdicts: readonly string[];
	statistics?: string;
	processFault?: string;
	fault?: string;
}>;

function readVerdicts(result: ExecResult, expected: readonly Verdict[], selfCheck: boolean) {
	const lines = outputLines(result.stdout);
	const statistics = selfCheck ? lines.filter((line) => PROOF_LINE.test(line)).at(-1) : undefined;
	const verdicts = selfCheck ? lines.filter((line) => !PROOF_LINE.test(line)) : lines;
	const broken = processFault(result);
	const fault =
		broken ??
		(sameLines(verdicts, expected)
			? undefined
			: `expected ${expected.join(" ")}, got ${showLines(verdicts)}`);
	const read: Verdicts = {
		verdicts,
		...(statistics === undefined ? {} : { statistics }),
		...(broken === undefined ? {} : { processFault: broken }),
		...(fault === undefined ? {} : { fault }),
	};
	return read;
}

/** Parse the answer to one `get-value` request: exactly one Boolean per input and nothing else. */
export function parseModel(text: string, inputs: readonly string[]): Model {
	const binding = String.raw`\(\s*([\w.]+)\s+(true|false)\s*\)`;
	if (!new RegExp(String.raw`^\s*\((?:\s*${binding})+\s*\)\s*$`).test(text))
		throw new Error(`malformed model ${JSON.stringify(text.slice(0, 200))}`);
	const model: Record<string, boolean> = Object.create(null);
	for (const [, name, value] of text.matchAll(new RegExp(binding, "g"))) {
		if (name === undefined || !inputs.includes(name))
			throw new Error(`the model binds an unrequested name ${name}`);
		if (Object.hasOwn(model, name)) throw new Error(`the model binds ${name} twice`);
		model[name] = value === "true";
	}
	for (const name of inputs)
		if (!Object.hasOwn(model, name)) throw new Error(`the model does not bind ${name}`);
	return model;
}

/** Ask for the inputs of a query whose last answer was `sat`. Never called after `unsat`. */
async function requestModel(
	z3: string,
	source: string,
	answers: number,
	inputs: readonly string[],
	exec: Exec,
): Promise<Model> {
	const query = `${source}\n(get-value (${inputs.join(" ")}))\n`;
	const result = await exec([z3, "-smt2", "-in"], query, DEADLINE_MS);
	const fault = processFault(result);
	if (fault) throw new Error(`model request: ${fault}`);
	const lines = outputLines(result.stdout);
	if (lines.slice(0, answers).some((line) => line !== "sat") || lines.length <= answers)
		throw new Error(`model request: unexpected answer ${firstLine(result)}`);
	return parseModel(lines.slice(answers).join("\n"), inputs);
}

function saveCounterexample(name: string, source: string, model: Model): string {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-counterexample-"));
	writeFileSync(join(directory, `${name}.smt2`), source);
	writeFileSync(join(directory, `${name}.model.json`), `${JSON.stringify(model, null, "\t")}\n`);
	return directory;
}

async function runObligation(
	obligation: Obligation,
	directory: string,
	z3: string,
	exec: Exec,
): Promise<{ row: Row; statistics: string; replay?: Replay }> {
	const { name, kind, expect, inputs = [] } = obligation;
	const path = join(directory, "smt", obligation.file);
	const source = readFileSync(path, "utf8");
	const reasons: string[] = [];

	const checked = readVerdicts(
		await exec([z3, ...SELF_CHECK, "-smt2", path], undefined, DEADLINE_MS),
		expect,
		true,
	);
	let checkedFault = checked.fault;
	if (!checkedFault && name === RUP_CONTROL && !/ \+rup [1-9]/.test(checked.statistics ?? ""))
		checkedFault = "the self-check verified no RUP step";
	if (checkedFault) reasons.push(`self-check run: ${checkedFault}`);

	const plain = readVerdicts(
		await exec([z3, "-smt2", path], undefined, DEADLINE_MS),
		expect,
		false,
	);
	if (plain.fault) reasons.push(`plain run: ${plain.fault}`);
	if (!checked.processFault && !plain.processFault && !sameLines(checked.verdicts, plain.verdicts))
		reasons.push(
			`the two runs disagree: self-check ${showLines(checked.verdicts)}, plain ${showLines(plain.verdicts)}`,
		);

	let model: Model | undefined;
	let replay: Replay | undefined;
	try {
		// The model request repeats the plain run, so only a clean plain `sat sat` promises a model.
		const counterexample = !plain.processFault && sameLines(plain.verdicts, ["sat", "sat"]);
		if (kind === "claim" && counterexample) {
			model = await requestModel(z3, source, expect.length, inputs, exec);
			reasons.push(`counterexample saved in ${saveCounterexample(name, source, model)}`);
		} else if (kind === "mutant" && reasons.length === 0) {
			model = await requestModel(z3, source, expect.length, inputs, exec);
			replay = REPLAYS[name]?.(model);
			if (!replay) throw new Error("no replay");
			if (replay.core !== replay.expected)
				throw new Error(`Core returned ${replay.core}, the tables give ${replay.expected}`);
			if (replay.core === replay.mutant)
				throw new Error(`replay does not separate the mutant: both give ${replay.core}`);
		}
	} catch (error) {
		reasons.push(error instanceof Error ? error.message : String(error));
	}

	return {
		row: {
			name,
			checked: checkedFault ? "fail" : "pass",
			plain: plain.fault ? "fail" : "pass",
			...(model ? { model } : {}),
			...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
		},
		statistics: checked.statistics ?? "(no proof steps)",
		...(replay ? { replay } : {}),
	};
}

/** `run` over another directory. Only the unit test uses it, to break a copy of the manifest. */
export async function runDirectory(
	directory: string,
	env: Readonly<Record<string, string | undefined>>,
	exec: Exec,
): Promise<number> {
	const stop = (code: 1 | 2, reason: string) => {
		console.error(code === 2 ? reason : `FAIL ${reason}`);
		return code;
	};
	const z3 = env.ROLEBOOK_Z3;
	if (!z3 || !isAbsolute(z3))
		return stop(2, "UNRUN_NO_SOLVER: set ROLEBOOK_Z3 to the absolute path of the pinned Z3");
	try {
		const { solver, obligations } = loadManifest(directory);
		const platform = `${process.platform}-${process.arch}`;
		if (!Object.hasOwn(solver.platforms, platform))
			return stop(2, `UNRUN_NO_PIN: no pinned Z3 for ${platform}`);
		const digest = createHash("sha256").update(readFileSync(z3)).digest("hex");
		if (digest !== solver.platforms[platform]?.executableSha256)
			return stop(
				1,
				`the executable's SHA-256 ${digest} is not the ${platform} pin; it was not run`,
			);
		const version = await exec([z3, "-version"], undefined, DEADLINE_MS);
		const versionFault = processFault(version);
		if (versionFault) return stop(1, `version request: ${versionFault}`);
		if (outputLines(version.stdout).join("\n") !== solver.versionText)
			return stop(1, `version request: expected ${solver.versionText}, got ${firstLine(version)}`);
		console.log(`${solver.versionText}\n${platform} executable SHA-256 ${digest}\n`);

		const rows: Row[] = [];
		let replayed = 0;
		console.log("obligation | self-check run | plain run | solver self-check statistics");
		for (const obligation of obligations) {
			const { row, statistics, replay } = await runObligation(obligation, directory, z3, exec);
			rows.push(row);
			console.log(`${row.name} | ${row.checked} | ${row.plain} | ${statistics}`);
			if (row.model) console.log(`  model ${JSON.stringify(row.model)}`);
			if (replay) {
				console.log(`  replay: Core ${replay.core}, mutant ${replay.mutant}`);
				if (!row.reason) replayed++;
			}
			if (row.reason) console.error(`  FAIL ${row.name}: ${row.reason}`);
		}
		const failed = rows.filter((row) => row.reason !== undefined).length;
		console.log(
			`\n${rows.length - failed} of ${rows.length} obligations passed, ${replayed} mutants replayed`,
		);
		if (failed > 0) return 1;
		if (replayed !== REQUIRED_REPLAYS)
			return stop(1, `replayed ${replayed} of the ${REQUIRED_REPLAYS} required mutants`);
		return 0;
	} catch (error) {
		return stop(1, error instanceof Error ? error.message : String(error));
	}
}

export async function run(
	env: Readonly<Record<string, string | undefined>>,
	exec: Exec,
): Promise<number> {
	return runDirectory(import.meta.dir, env, exec);
}

/** Read one stream up to the limit. Beyond it, `stop` ends the process and the result is a failure. */
async function readBounded(stream: ReadableStream<Uint8Array>, stop: () => void) {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of stream) {
		size += chunk.byteLength;
		if (size > STREAM_LIMIT) {
			stop();
			break;
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

export const spawnExec: Exec = async (cmd, stdin, ms) => {
	const child = Bun.spawn([...cmd], {
		stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
		stdout: "pipe",
		stderr: "pipe",
		env: {},
	});
	let expired = false;
	const deadline = setTimeout(() => {
		expired = true;
		child.kill("SIGKILL");
	}, ms);
	let overflow = false;
	const stop = () => {
		overflow = true;
		child.kill("SIGKILL");
	};
	const [stdout, stderr] = await Promise.all([
		readBounded(child.stdout, stop),
		readBounded(child.stderr, stop),
		child.exited,
	]).finally(() => clearTimeout(deadline));
	return {
		// An overflow is never a clean exit, even if the process ended before the kill arrived.
		exitCode: overflow ? null : child.exitCode,
		stdout,
		stderr: overflow ? `output exceeded ${STREAM_LIMIT} bytes on one stream` : stderr,
		timedOut: expired && !overflow && child.signalCode === "SIGKILL",
	};
};

if (import.meta.main) process.exit(await run(process.env, spawnExec));
