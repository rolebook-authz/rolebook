import { decodeContractBytes, isJsonObject, type JsonObject } from "./decoder.js";
import {
	type CheckEnvelope,
	type CorpusManifest,
	type ProbeTruth,
	sameDecodedValue,
	VALUE_OPERATORS,
	validatedProbes,
} from "./manifest.js";

/**
 * ROLEBOOK-72 operator/type matrix (R15, R22, R23, A3). The tables below are authored from the
 * contract statements C6 and C22-C32, not computed by running Core. vectors.ts turns every cell into
 * a paired probe (or, for literal operands, a compile vector) whose expectation is the authored
 * truth, and the A1 run checks those expectations against the pinned Core.
 *
 * Coverage is credited only from decoded inputs: a probe counts for a cell when its R22 pair
 * validates structurally from its bytes and its decoded fact and operand values are the cell's
 * samples. Tags and vector counts earn nothing.
 */
export const JSON_TYPES = ["null", "boolean", "number", "string", "array", "object"] as const;
export type JsonType = (typeof JSON_TYPES)[number];
export type ValueOperatorName = (typeof VALUE_OPERATORS)[number];

/** Core's ValueOperator union: every value operator that takes an operand (not `exists`). */
export const OPERAND_OPERATORS = [
	"equals",
	"notEquals",
	"oneOf",
	"noneOf",
	"contains",
	"containsAll",
	"sizeEquals",
	"startsWith",
	"endsWith",
	"lessThan",
	"lessThanOrEqual",
	"greaterThan",
	"greaterThanOrEqual",
] as const;
export type OperandOperator = (typeof OPERAND_OPERATORS)[number];

/** The JSON type of a decoded value, or undefined for anything JSON cannot denote. */
export function jsonType(value: unknown): JsonType | undefined {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	switch (typeof value) {
		case "boolean":
			return "boolean";
		case "number":
			return "number";
		case "string":
			return "string";
		case "object":
			return "object";
		default:
			return undefined;
	}
}

/**
 * One fact sample per JSON type. Operand samples are equal values held in separate objects, so the
 * diagonal compares structurally equal arrays and objects that are never the same reference.
 */
export const ACTUAL_SAMPLES: Readonly<Record<JsonType, unknown>> = {
	null: null,
	boolean: true,
	number: 2,
	string: "ab",
	array: ["ab", 2],
	object: { k: 2 },
};
export const OPERAND_SAMPLES: Readonly<Record<JsonType, unknown>> = {
	null: null,
	boolean: true,
	number: 2,
	string: "ab",
	array: ["ab", 2],
	object: { k: 2 },
};
/** The array operand of oneOf and noneOf: it holds a value equal to every actual sample. */
export const MEMBERSHIP_OPERAND: readonly unknown[] = [null, true, 2, "ab", ["ab", 2], { k: 2 }];
/** Literal operand samples for the compile matrix (C6). */
export const LITERAL_SAMPLES: Readonly<Record<JsonType, unknown>> = OPERAND_SAMPLES;

export function operandSample(operator: OperandOperator, type: JsonType): unknown {
	const membership = operator === "oneOf" || operator === "noneOf";
	return membership && type === "array" ? MEMBERSHIP_OPERAND : OPERAND_SAMPLES[type];
}

/**
 * Expected truth for every operand operator, actual fact type (row) and resolved operand type
 * (column), both in JSON_TYPES order: null, boolean, number, string, array, object. t = true,
 * f = false, u = unknown. Values are the samples above (C24-C30).
 */
export const TYPE_MATRIX: Readonly<Record<OperandOperator, readonly string[]>> = {
	// C24: structural equality; equal samples on the diagonal, no coercion across types.
	equals: ["tfffff", "ftffff", "fftfff", "ffftff", "fffftf", "ffffft"],
	notEquals: ["fttttt", "tftttt", "ttfttt", "tttftt", "ttttft", "tttttf"],
	// C25: membership needs an array operand; MEMBERSHIP_OPERAND holds every actual sample.
	oneOf: ["uuuutu", "uuuutu", "uuuutu", "uuuutu", "uuuutu", "uuuutu"],
	noneOf: ["uuuufu", "uuuufu", "uuuufu", "uuuufu", "uuuufu", "uuuufu"],
	// C26: ["ab", 2] holds 2 and "ab" but neither null, true, the array nor the object;
	// "ab" contains "ab"; every other pairing is unknown.
	contains: ["uuuuuu", "uuuuuu", "uuuuuu", "uuutuu", "ffttff", "uuuuuu"],
	// C27: only an array fact with a non-empty array operand is known.
	containsAll: ["uuuuuu", "uuuuuu", "uuuuuu", "uuuuuu", "uuuutu", "uuuuuu"],
	// C28: "ab" and ["ab", 2] both have size 2; only an integer operand is known.
	sizeEquals: ["uuuuuu", "uuuuuu", "uuuuuu", "uutuuu", "uutuuu", "uuuuuu"],
	// C29: a string fact and a non-empty string operand.
	startsWith: ["uuuuuu", "uuuuuu", "uuuuuu", "uuutuu", "uuuuuu", "uuuuuu"],
	endsWith: ["uuuuuu", "uuuuuu", "uuuuuu", "uuutuu", "uuuuuu", "uuuuuu"],
	// C30: two numbers or two strings; the samples are equal (2 vs 2, "ab" vs "ab").
	lessThan: ["uuuuuu", "uuuuuu", "uufuuu", "uuufuu", "uuuuuu", "uuuuuu"],
	lessThanOrEqual: ["uuuuuu", "uuuuuu", "uutuuu", "uuutuu", "uuuuuu", "uuuuuu"],
	greaterThan: ["uuuuuu", "uuuuuu", "uufuuu", "uuufuu", "uuuuuu", "uuuuuu"],
	greaterThanOrEqual: ["uuuuuu", "uuuuuu", "uutuuu", "uuutuu", "uuuuuu", "uuuuuu"],
};

const TRUTH_LETTERS: Readonly<Record<string, ProbeTruth>> = { t: "true", f: "false", u: "unknown" };

export function matrixTruth(
	operator: OperandOperator,
	actual: JsonType,
	operand: JsonType,
): ProbeTruth {
	const row = TYPE_MATRIX[operator][JSON_TYPES.indexOf(actual)] ?? "";
	const letter = row[JSON_TYPES.indexOf(operand)] ?? "";
	const truth = Object.hasOwn(TRUTH_LETTERS, letter) ? TRUTH_LETTERS[letter] : undefined;
	if (truth === undefined)
		throw new Error(`TYPE_MATRIX has no cell ${operator} ${actual} ${operand}`);
	return truth;
}

/**
 * Missing values (C22, C32, C31), recorded apart from the type matrix: a missing fact, or a missing
 * operand fact, is unknown for every operand operator whatever the other side holds; exists is
 * true for any present value (null included) and false for a missing one.
 */
export const MISSING_TRUTH = {
	factMissingLiteral: "unknown",
	factMissingOperandFact: "unknown",
	operandFactMissing: "unknown",
	existsPresent: "true",
	existsMissing: "false",
} as const satisfies Readonly<Record<string, ProbeTruth>>;

/** C5, C6: the literal operand types each operator compiles with (all others reject the policy). */
export const LITERAL_ACCEPTS: Readonly<Record<ValueOperatorName, readonly JsonType[]>> = {
	equals: JSON_TYPES,
	notEquals: JSON_TYPES,
	oneOf: ["array"],
	noneOf: ["array"],
	contains: JSON_TYPES,
	containsAll: ["array"],
	sizeEquals: ["number"],
	startsWith: ["string"],
	endsWith: ["string"],
	lessThan: ["number", "string"],
	lessThanOrEqual: ["number", "string"],
	greaterThan: ["number", "string"],
	greaterThanOrEqual: ["number", "string"],
	exists: ["boolean"],
};

export interface FactValue {
	readonly exists: boolean;
	readonly value: unknown;
}

const MISSING: FactValue = { exists: false, value: undefined };

/**
 * Locate a fact path in decoded check facts, to classify coverage only (C22): own members of plain
 * objects below subject (attributes plus the reserved type and id), resource (attributes plus ref
 * type and id) or context. Arrays and scalars are not traversed. This classifies inputs; it decides
 * nothing, and the probe's expected truth still comes from the authored tables.
 */
export function locateFact(envelope: CheckEnvelope, path: string): FactValue {
	const [root = "", ...segments] = path.split(".");
	let current: unknown;
	if (root === "context") {
		current = envelope.binding.context;
	} else if (root === "subject" || root === "resource") {
		const holder = root === "subject" ? envelope.binding.subject : envelope.resource;
		const ref = root === "subject" ? holder : isJsonObject(holder) ? holder.ref : undefined;
		if (!isJsonObject(holder) || !isJsonObject(ref)) return MISSING;
		const attributes = isJsonObject(holder.attributes) ? holder.attributes : {};
		current = { ...attributes, type: ref.type, id: ref.id };
	} else {
		return MISSING;
	}
	for (const segment of segments) {
		if (!isJsonObject(current) || !Object.hasOwn(current, segment)) return MISSING;
		current = current[segment];
	}
	return { exists: true, value: current };
}

function factReferencePath(value: unknown): string | undefined {
	const reference =
		isJsonObject(value) && Object.keys(value).length === 1 && typeof value.fact === "string";
	return reference ? (value.fact as string) : undefined;
}

export type CellSide = JsonType | "missing";

export interface OperatorCell {
	readonly probe: string;
	readonly operator: ValueOperatorName;
	readonly operandKind: "fact" | "literal" | "none";
	readonly actual: CellSide;
	readonly operand: CellSide | "none";
	/** Both present sides are exactly the matrix samples for their types. */
	readonly samples: boolean;
	readonly truth: ProbeTruth;
}

function sideOf(found: FactValue): CellSide {
	return found.exists ? (jsonType(found.value) ?? "missing") : "missing";
}

/** Classify every validated value-operator probe by its decoded fact and operand. */
export function operatorCells(
	manifest: CorpusManifest,
	readWire: (id: string) => Uint8Array | undefined,
): OperatorCell[] {
	const cells: OperatorCell[] = [];
	for (const { probe, subject, condition, envelope } of validatedProbes(manifest, readWire)) {
		if (!subject.startsWith("op:") || !isJsonObject(condition)) continue;
		const operator = subject.slice("op:".length) as ValueOperatorName;
		const actualValue = locateFact(envelope, String(condition.fact));
		const actual = sideOf(actualValue);
		const operandPath = operator === "exists" ? undefined : factReferencePath(condition.value);
		let operandKind: OperatorCell["operandKind"] = "literal";
		let operand: OperatorCell["operand"] = "none";
		let samples = actualValue.exists && sameDecodedValue(actualValue.value, sampleOf(actual));
		if (operandPath !== undefined) {
			const operandValue = locateFact(envelope, operandPath);
			operandKind = "fact";
			operand = sideOf(operandValue);
			const expected =
				operand === "missing" ? undefined : operandSample(operator as OperandOperator, operand);
			samples = samples && operandValue.exists && sameDecodedValue(operandValue.value, expected);
		} else if (Object.hasOwn(condition, "value")) {
			operand = jsonType(condition.value) ?? "missing";
		} else {
			operandKind = "none";
		}
		cells.push({
			probe: probe.id,
			operator,
			operandKind,
			actual,
			operand,
			samples,
			truth: probe.truth,
		});
	}
	return cells;
}

function sampleOf(side: CellSide): unknown {
	return side === "missing" ? undefined : ACTUAL_SAMPLES[side];
}

/**
 * Every reachable cell that lacks a validated probe, or whose probe disagrees with the authored
 * truth. Type-matrix cells are dynamic: fact against fact operand, both holding the samples.
 */
export function matrixGaps(cells: readonly OperatorCell[]): string[] {
	const gaps: string[] = [];
	const need = (label: string, truth: ProbeTruth, found: readonly OperatorCell[]) => {
		if (found.length === 0) gaps.push(`${label}: no validated probe`);
		for (const cell of found)
			if (cell.truth !== truth)
				gaps.push(`${label}: probe ${cell.probe} records ${cell.truth}, the matrix says ${truth}`);
	};
	for (const operator of OPERAND_OPERATORS) {
		const mine = cells.filter((cell) => cell.operator === operator);
		for (const actual of JSON_TYPES)
			for (const operand of JSON_TYPES)
				need(
					`${operator} ${actual} fact x ${operand} fact operand`,
					matrixTruth(operator, actual, operand),
					mine.filter(
						(cell) =>
							cell.operandKind === "fact" &&
							cell.samples &&
							cell.actual === actual &&
							cell.operand === operand,
					),
				);
		need(
			`${operator} missing fact x literal`,
			MISSING_TRUTH.factMissingLiteral,
			mine.filter((cell) => cell.operandKind === "literal" && cell.actual === "missing"),
		);
		need(
			`${operator} missing fact x present fact operand`,
			MISSING_TRUTH.factMissingOperandFact,
			mine.filter(
				(cell) =>
					cell.operandKind === "fact" && cell.actual === "missing" && cell.operand !== "missing",
			),
		);
		need(
			`${operator} present fact x missing fact operand`,
			MISSING_TRUTH.operandFactMissing,
			mine.filter(
				(cell) =>
					cell.operandKind === "fact" && cell.actual !== "missing" && cell.operand === "missing",
			),
		);
	}
	const exists = cells.filter((cell) => cell.operator === "exists" && cell.operandKind === "none");
	for (const actual of JSON_TYPES)
		need(
			`exists ${actual} fact`,
			MISSING_TRUTH.existsPresent,
			exists.filter((cell) => cell.actual === actual),
		);
	need(
		"exists missing fact",
		MISSING_TRUTH.existsMissing,
		exists.filter((cell) => cell.actual === "missing"),
	);
	return gaps;
}

export interface LiteralCell {
	readonly vector: string;
	readonly operator: ValueOperatorName;
	readonly literal: JsonType;
	readonly accepted: boolean;
}

/**
 * The single condition of a compile-matrix input: one role holding exactly
 * `[allow P where {fact: "resource.v", operator, value}]` for the request permission P.
 */
function soleLiteralLeaf(envelope: CheckEnvelope): JsonObject | undefined {
	const roles = envelope.policy.roles;
	const role =
		isJsonObject(roles) && Object.keys(roles).length === 1 ? Object.values(roles)[0] : {};
	const rules = isJsonObject(role) && Array.isArray(role.rules) ? role.rules : [];
	const [rule] = rules;
	if (rules.length !== 1 || !isJsonObject(rule) || rule.effect !== "allow") return undefined;
	if (rule.permission !== envelope.request.permission || Object.keys(rule).length !== 3)
		return undefined;
	const leaf = rule.where;
	const keys = isJsonObject(leaf) ? Object.keys(leaf).sort().join(",") : "";
	if (keys !== "fact,operator,value" || !isJsonObject(leaf) || leaf.fact !== "resource.v")
		return undefined;
	return VALUE_OPERATORS.includes(leaf.operator as ValueOperatorName) ? leaf : undefined;
}

/**
 * Classify compile-matrix vectors from their bytes: a single literal leaf on the missing fact
 * resource.v whose value is exactly a literal sample. A decision outcome means the literal
 * compiled; policy_rejected means Core refused it.
 */
export function literalCells(
	manifest: CorpusManifest,
	readWire: (id: string) => Uint8Array | undefined,
): LiteralCell[] {
	const cells: LiteralCell[] = [];
	for (const vector of manifest.vectors) {
		const outcome = vector.expect.outcome;
		if (outcome !== "decision" && outcome !== "policy_rejected") continue;
		const bytes = readWire(vector.id);
		const decoded = bytes === undefined ? undefined : decodeContractBytes(bytes);
		if (decoded === undefined || !decoded.ok || decoded.envelope.kind !== "check") continue;
		const leaf = soleLiteralLeaf(decoded.envelope);
		if (leaf === undefined || locateFact(decoded.envelope, "resource.v").exists) continue;
		const literal = jsonType(leaf.value);
		if (literal === undefined || !sameDecodedValue(leaf.value, LITERAL_SAMPLES[literal])) continue;
		const operator = leaf.operator as ValueOperatorName;
		cells.push({ vector: vector.id, operator, literal, accepted: outcome === "decision" });
	}
	return cells;
}

/** Every operator x literal-type cell without a compile vector, or recorded against LITERAL_ACCEPTS. */
export function literalGaps(cells: readonly LiteralCell[]): string[] {
	const gaps: string[] = [];
	for (const operator of VALUE_OPERATORS)
		for (const literal of JSON_TYPES) {
			const accepted = LITERAL_ACCEPTS[operator].includes(literal);
			const found = cells.filter((cell) => cell.operator === operator && cell.literal === literal);
			const label = `${operator} ${literal} literal`;
			if (found.length === 0) gaps.push(`${label}: no compile vector`);
			for (const cell of found)
				if (cell.accepted !== accepted)
					gaps.push(`${label}: ${cell.vector} ${cell.accepted ? "compiles" : "is rejected"}`);
		}
	return gaps;
}
