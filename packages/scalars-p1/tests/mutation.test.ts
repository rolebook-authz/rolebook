import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFixtures } from "./fixture-loader.js";

/**
 * Source mutation testing. Each mutant applies one exact, unique edit to a fresh temporary copy of
 * the real src/ (never the repository), and a child process runs the shared fixture corpus against
 * that copy. The mutant is killed only if its named witness fixture disagrees. A target that does
 * not occur exactly once, or a worker that fails to run, is a harness error, never a kill.
 */
interface Mutant {
	readonly id: string;
	readonly file: string;
	readonly find: string;
	readonly replace: string;
	readonly witness: string;
}

const ROOT = join(import.meta.dir, "..");
const WORKER = join(import.meta.dir, "mutation-worker.ts");
const ROUNDING =
	"twiceRemainder > denominator || (twiceRemainder === denominator && (quotient & 1n) === 1n)";

const MUTANTS: readonly Mutant[] = [
	{
		id: "ties away from zero",
		file: "number.ts",
		find: "(twiceRemainder === denominator && (quotient & 1n) === 1n)",
		replace: "twiceRemainder === denominator",
		witness: "number.tie-one-to-even-down",
	},
	{
		id: "ties towards zero",
		file: "number.ts",
		find: ROUNDING,
		replace: "twiceRemainder > denominator",
		witness: "number.tie-one-to-even-up",
	},
	{
		id: "truncation instead of rounding",
		file: "number.ts",
		find: ROUNDING,
		replace: "false",
		witness: "number.tenth",
	},
	{
		id: "binary exponent estimate not corrected",
		file: "number.ts",
		find: "const binaryExponent = reachesEstimate ? estimate : estimate - 1;",
		replace: "const binaryExponent = estimate;",
		witness: "number.tenth",
	},
	{
		id: "carry into the next binade ignored",
		file: "number.ts",
		find: "if (quotient === TWO_53) {",
		replace: "if (quotient === TWO_53 + 1n) {",
		witness: "number.round-up-carry-to-two",
	},
	{
		id: "sign bit dropped",
		file: "number.ts",
		find: "if (negative) bits |= SIGN_BIT;",
		replace: "if (negative) bits |= 0n;",
		witness: "number.negative-tenth",
	},
	{
		id: "negative zero becomes positive zero",
		file: "number.ts",
		find: "return token.negative ? -0 : 0;",
		replace: "return 0;",
		witness: "number.negative-zero-fraction",
	},
	{
		id: "short integer negative zero becomes positive zero",
		file: "number.ts",
		find: "return token.negative ? -value : value;",
		replace: "return token.negative ? 0 - value : value;",
		witness: "number.negative-zero",
	},
	{
		id: "short integer path admits 16 digits",
		file: "number.ts",
		find: "const EXACT_INTEGER_DIGITS = 15;",
		replace: "const EXACT_INTEGER_DIGITS = 16;",
		witness: "number.range-two-pow-53-plus-one",
	},
	{
		id: "short integer path ignores a fraction",
		file: "number.ts",
		find: "token.fracStart === token.fracEnd &&",
		replace: "",
		witness: "number.tenth",
	},
	{
		id: "short integer path ignores an exponent",
		file: "number.ts",
		find: "token.expStart === token.expEnd &&",
		replace: "",
		witness: "number.one-shifted-down",
	},
	{
		id: "magnitude exponent bound off by one",
		file: "number.ts",
		find: 'if (adjusted > BOUND_ADJUSTED_EXPONENT) return "number_range";',
		replace: 'if (adjusted > BOUND_ADJUSTED_EXPONENT + 1) return "number_range";',
		witness: "number.range-1e16",
	},
	{
		id: "bound prefix comparison inclusive",
		file: "number.ts",
		find: 'if (prefix > BOUND_DIGITS) return "number_range";',
		replace: 'if (prefix >= BOUND_DIGITS) return "number_range";',
		witness: "number.max-safe",
	},
	{
		id: "digits beyond an equal bound prefix ignored",
		file: "number.ts",
		find: 'if (prefix === BOUND_DIGITS && significand.length > 16) return "number_range";',
		replace: "// removed",
		witness: "number.range-fraction-over-bound",
	},
	{
		id: "underflow shortcut one decade early",
		file: "number.ts",
		find: 'if (adjusted < UNDERFLOW_ADJUSTED_EXPONENT) return "number_underflow";',
		replace: 'if (adjusted <= UNDERFLOW_ADJUSTED_EXPONENT) return "number_underflow";',
		witness: "number.underflow-neighbor-admit",
	},
	{
		id: "least subnormal exponent off by one",
		file: "number.ts",
		find: "const MIN_ULP_EXPONENT = -1074;",
		replace: "const MIN_ULP_EXPONENT = -1075;",
		witness: "number.min-subnormal",
	},
	{
		id: "subnormals flushed instead of gradual underflow",
		file: "number.ts",
		find: "if (ulpExponent < MIN_ULP_EXPONENT) ulpExponent = MIN_ULP_EXPONENT;",
		replace: 'if (ulpExponent < MIN_ULP_EXPONENT) return "number_underflow";',
		witness: "number.max-subnormal",
	},
	{
		id: "token byte cap 257",
		file: "number.ts",
		find: 'if (token.end - token.start > P1_MAX_NUMBER_TOKEN_BYTES) return "number_limit";',
		replace: 'if (token.end - token.start > P1_MAX_NUMBER_TOKEN_BYTES + 1) return "number_limit";',
		witness: "number.zero-long-mantissa-257",
	},
	{
		id: "exponent digit cap 7",
		file: "number.ts",
		find: 'if (token.expEnd - token.expStart > P1_MAX_EXPONENT_DIGITS) return "number_limit";',
		replace:
			'if (token.expEnd - token.expStart > P1_MAX_EXPONENT_DIGITS + 1) return "number_limit";',
		witness: "number.zero-exponent-seven-digits",
	},
	{
		id: "duplicate member names admitted",
		file: "parse.ts",
		find: 'if (hasOwn(frame.object as P1Object, key)) return this.fail("duplicate_key");',
		replace: "// removed",
		witness: "key.duplicate-after-escape",
	},
	{
		id: "member limit off by one",
		file: "parse.ts",
		find: "if (frame.count >= limits.maxObjectMembers)",
		replace: "if (frame.count > limits.maxObjectMembers)",
		witness: "limits.members-over",
	},
	{
		id: "array limit off by one",
		file: "parse.ts",
		find: "if (top.count >= limits.maxArrayEntries)",
		replace: "if (top.count > limits.maxArrayEntries)",
		witness: "limits.array-over",
	},
	{
		id: "value limit off by one",
		file: "parse.ts",
		find: "if (this.values >= limits.maxValues)",
		replace: "if (this.values > limits.maxValues)",
		witness: "limits.values-over",
	},
	{
		id: "depth limit off by one",
		file: "parse.ts",
		find: "if (stack.length >= limits.maxDepth)",
		replace: "if (stack.length > limits.maxDepth)",
		witness: "limits.depth-over",
	},
	{
		id: "string limit inclusive",
		file: "parse.ts",
		find: "if (size > maximum) {",
		replace: "if (size >= maximum) {",
		witness: "limits.string-exact",
	},
	{
		id: "escaped three-byte scalar undercounted",
		file: "parse.ts",
		find: "size += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;",
		replace: "size += unit < 0x80 ? 1 : 2;",
		witness: "limits.string-escaped-three-byte-over",
	},
	{
		id: "lone low surrogate escape admitted",
		file: "parse.ts",
		find: "} else if (unit >= 0xdc00 && unit <= 0xdfff) {",
		replace: "} else if (unit >= 0xdc00 && unit <= 0xdbff) {",
		witness: "string.lone-low-surrogate",
	},
	{
		id: "high surrogate accepted as the low half",
		file: "parse.ts",
		find: "if (low < 0xdc00 || low > 0xdfff) {",
		replace: "if (low < 0xd800 || low > 0xdfff) {",
		witness: "string.high-surrogate-then-high",
	},
	{
		id: "uppercase hexadecimal rejected",
		file: "parse.ts",
		find: "const lower = byte | 0x20;",
		replace: "const lower = byte;",
		witness: "string.escaped-pair",
	},
	{
		id: "unescaped control characters admitted",
		file: "parse.ts",
		find: "if (byte === undefined || byte < SPACE) {",
		replace: "if (byte === undefined) {",
		witness: "string.raw-control",
	},
	{
		id: "trailing content admitted",
		file: "parse.ts",
		find: 'return byte === undefined ? { ok: true, value: this.root } : this.fail("invalid_json");',
		replace: "return { ok: true, value: this.root };",
		witness: "structure.trailing-garbage",
	},
	{
		id: "three-byte overlong admitted",
		file: "utf8.ts",
		find: "low = 0xa0;",
		replace: "low = 0x80;",
		witness: "utf8.overlong-e0",
	},
	{
		id: "encoded surrogate admitted",
		file: "utf8.ts",
		find: "high = 0x9f;",
		replace: "high = 0xbf;",
		witness: "utf8.encoded-surrogate",
	},
	{
		id: "scalar above U+10FFFF admitted",
		file: "utf8.ts",
		find: "high = 0x8f;",
		replace: "high = 0xbf;",
		witness: "utf8.above-max-scalar",
	},
	{
		id: "truncated sequence at end admitted",
		file: "utf8.ts",
		find: "if (index + continuation >= length) return false;",
		replace: "if (index + continuation > length) return false;",
		witness: "utf8.truncated-two-byte-at-end",
	},
	{
		id: "byte limit inclusive",
		file: "index.ts",
		find: 'if (length > budgets.maxBytes) return failure("byte_limit");',
		replace: 'if (length >= budgets.maxBytes) return failure("byte_limit");',
		witness: "limits.bytes-exact",
	},
	{
		id: "negative budgets admitted",
		file: "limits.ts",
		find: "budget < 0",
		replace: "budget < -1",
		witness: "invalid-limits.negative",
	},
];

interface WorkerReport {
	readonly total: number;
	readonly disagreements: readonly string[];
}

function runCorpus(mutant: Mutant | undefined): WorkerReport {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-p1-mutant-"));
	try {
		cpSync(join(ROOT, "src"), join(directory, "src"), { recursive: true });
		if (mutant !== undefined) {
			const path = join(directory, "src", mutant.file);
			const text = readFileSync(path, "utf8");
			const occurrences = text.split(mutant.find).length - 1;
			if (occurrences !== 1)
				throw new Error(`${mutant.id}: edit target occurs ${occurrences} times in ${mutant.file}`);
			writeFileSync(
				path,
				text.replace(mutant.find, () => mutant.replace),
			);
		}
		const run = spawnSync(process.execPath, [WORKER, join(directory, "src", "index.ts")], {
			cwd: ROOT,
			encoding: "utf8",
			timeout: 60_000,
		});
		if (run.status !== 0)
			throw new Error(`${mutant?.id ?? "control"}: worker exited ${run.status}: ${run.stderr}`);
		const lines = run.stdout.trim().split("\n");
		return JSON.parse(lines[lines.length - 1] as string) as WorkerReport;
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("mutation detection", () => {
	const ids = new Set(loadFixtures().cases.map((fixture) => fixture.id));

	test("every witness names a fixture case", () => {
		for (const mutant of MUTANTS)
			expect({ mutant: mutant.id, known: ids.has(mutant.witness) }).toEqual({
				mutant: mutant.id,
				known: true,
			});
	});

	test("the unmutated copy agrees with every case", () => {
		expect(runCorpus(undefined)).toEqual({ total: ids.size, disagreements: [] });
	}, 60_000);

	test.each(MUTANTS.map((mutant) => [mutant.id, mutant] as const))(
		"killed: %s",
		(_id, mutant: Mutant) => {
			expect(runCorpus(mutant).disagreements).toContain(mutant.witness);
		},
		60_000,
	);
});
