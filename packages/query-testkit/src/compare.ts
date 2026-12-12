import { isObject, isRecord, MISSING, NONE, ownData, thrownCode } from "./capture.js";
import { computeExpectation, type OracleMethods } from "./oracle.js";
import { traverse } from "./traversal.js";
import type { QueryCase, QueryFinding, QueryReport } from "./types.js";

type Operation = QueryFinding["operation"];
type Refusal = "BUDGET_EXCEEDED" | "PLAN_UNSUPPORTED" | "TRANSACTION_FAILED";
type Method = (...args: never[]) => unknown;

/** The candidate's methods, looked up once at the start of the comparison, and their receiver. */
interface CandidateMethods {
	readonly receiver: object;
	readonly page: Method;
	readonly count: Method;
	readonly pageWithTotal: Method;
}

const OPERATIONS: readonly string[] = ["page", "count", "pageWithTotal"];
const REFUSALS: readonly string[] = ["BUDGET_EXCEEDED", "PLAN_UNSUPPORTED", "TRANSACTION_FAILED"];
const MAX_SIZE = 100;
const MAX_PAGES = 1_000_000;

function configurationError(message: string): Error {
	return new Error(`query-testkit configuration error: ${message}`);
}

/**
 * Look up an adapter's methods once. An adapter may be any object or function exposing them, own
 * or inherited, so class instances and callable adapters work; they are called with the adapter
 * as receiver.
 */
function methods(value: unknown, name: string, members: readonly string[]) {
	if (!isObject(value) && typeof value !== "function")
		throw configurationError(`${name} must be an object`);
	const found: Record<string, Method> = Object.create(null);
	for (const member of members) {
		const method: unknown = (value as Record<string, unknown>)[member];
		if (typeof method !== "function")
			throw configurationError(`${name}.${member} must be a function`);
		found[member] = method as Method;
	}
	return { receiver: value as object, ...found };
}

function requireInteger(value: unknown, name: string, max: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
		throw configurationError(`${name} must be a safe integer from 1 to ${max}`);
	return value;
}

/**
 * Validate the optional refusal map as harness configuration and take a detached copy. Only a
 * missing own property declares nothing; a present map, even an own `undefined`, must be a record.
 * Every own key, string or symbol, enumerable or not, must be one of the three operations and hold
 * a known refusal code as an own data property. Only the validated entries are stored, in a Map,
 * so nothing inherited can ever be read as a declared refusal.
 */
function readRefusals(value: unknown): ReadonlyMap<string, Refusal> {
	const copy = new Map<string, Refusal>();
	if (value === MISSING) return copy;
	if (value === NONE) throw configurationError("expectedRefusals must be a data property");
	if (!isRecord(value)) throw configurationError("expectedRefusals must be an object");
	let keys: (string | symbol)[];
	try {
		keys = Reflect.ownKeys(value);
	} catch {
		throw configurationError("expectedRefusals cannot be read");
	}
	for (const key of keys) {
		if (typeof key !== "string" || !OPERATIONS.includes(key))
			throw configurationError(`expectedRefusals has an unknown operation ${String(key)}`);
		const refusal = ownData(value, key);
		if (typeof refusal !== "string" || !REFUSALS.includes(refusal))
			throw configurationError(`expectedRefusals.${key} is not a known refusal code`);
		copy.set(key, refusal as Refusal);
	}
	return copy;
}

/** The arguments of a single initial call. */
function initialArguments(operation: Operation, size: number): unknown[] {
	return operation === "count" ? [] : [size, null];
}

/**
 * A single initial call that must fail with exactly `code`. The call is awaited directly and the
 * thrown code captured in the first continuation.
 */
async function expectFailure(
	candidate: CandidateMethods,
	operation: Operation,
	size: number,
	code: string,
	findings: QueryFinding[],
): Promise<void> {
	try {
		await Reflect.apply(
			candidate[operation],
			candidate.receiver,
			initialArguments(operation, size),
		);
	} catch (error) {
		if (thrownCode(error) !== code) findings.push({ code: "WRONG_FAILURE", operation });
		return;
	}
	findings.push({ code: "FALSE_SUCCESS", operation });
}

function freezeReport(findings: readonly QueryFinding[]): QueryReport {
	const frozen = Object.freeze(findings.map((finding) => Object.freeze({ ...finding })));
	return Object.freeze({ passed: frozen.length === 0, findings: frozen });
}

/**
 * Compare an application's authorized list with an independent reference: every candidate
 * operation (page traversal, count, page-with-total traversal) against the reference keys, order,
 * exact total and failure. Invalid configuration and oracle programming errors reject.
 */
export async function compareAuthorizedList(input: QueryCase): Promise<QueryReport> {
	if (!isRecord(input)) throw configurationError("the case must be an object");
	// The case and its refusal map are captured once, as own data, before any adapter method is
	// looked up: a method getter cannot change them.
	const size = requireInteger(ownData(input, "size"), "size", MAX_SIZE);
	const maxPages = requireInteger(ownData(input, "maxPages"), "maxPages", MAX_PAGES);
	const oracleValue = ownData(input, "oracle");
	const candidateValue = ownData(input, "candidate");
	// Only an own map declares refusals: an absent map means none, whatever the prototype holds.
	const refusals = readRefusals(ownData(input, "expectedRefusals"));
	const oracle = methods(oracleValue, "oracle", [
		"authority",
		"keys",
		"load",
	]) as unknown as OracleMethods;
	const candidate = methods(candidateValue, "candidate", [
		"page",
		"count",
		"pageWithTotal",
	]) as unknown as CandidateMethods;

	const expected = await computeExpectation(oracle);
	const findings: QueryFinding[] = [];

	if (!expected.ok) {
		// The reference result takes precedence over any declared operational refusal.
		for (const operation of OPERATIONS as readonly Operation[])
			await expectFailure(candidate, operation, size, expected.code, findings);
		return freezeReport(findings);
	}

	const pageRefusal = refusals.get("page");
	if (pageRefusal) await expectFailure(candidate, "page", size, pageRefusal, findings);
	else
		await traverse({
			operation: "page",
			size,
			maxPages,
			expected: expected.keys,
			receiver: candidate.receiver,
			method: candidate.page,
			findings,
		});

	const countRefusal = refusals.get("count");
	if (countRefusal) await expectFailure(candidate, "count", size, countRefusal, findings);
	else {
		try {
			const total: unknown = await Reflect.apply(candidate.count, candidate.receiver, []);
			if (typeof total !== "bigint" || total !== BigInt(expected.keys.length))
				findings.push({ code: "TOTAL", operation: "count" });
		} catch {
			findings.push({ code: "UNEXPECTED_FAILURE", operation: "count" });
		}
	}

	const totalRefusal = refusals.get("pageWithTotal");
	if (totalRefusal) await expectFailure(candidate, "pageWithTotal", size, totalRefusal, findings);
	else
		await traverse({
			operation: "pageWithTotal",
			size,
			maxPages,
			expected: expected.keys,
			receiver: candidate.receiver,
			method: candidate.pageWithTotal,
			findings,
		});

	return freezeReport(findings);
}
