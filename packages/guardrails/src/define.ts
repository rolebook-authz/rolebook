import { createHash } from "node:crypto";
import { dataArray, dataRecord, type SnapshotError } from "./snapshot.js";
import type {
	GuardrailCondition,
	GuardrailEffect,
	GuardrailException,
	GuardrailOperator,
	GuardrailPolicy,
	GuardrailScalar,
	GuardrailSet,
	GuardrailStatus,
} from "./types.js";

export const GUARDRAILS_FORMAT = "rolebook.guardrails/1";

export const GUARDRAIL_LIMITS = Object.freeze({
	policies: 256,
	conditions: 16,
	values: 64,
	exceptions: 8,
	approvers: 32,
	text: 256,
	description: 1024,
	refId: 128,
	minTtlSeconds: 60,
	maxTtlSeconds: 30 * 24 * 60 * 60,
});

export type GuardrailsErrorCode =
	| "INVALID_GUARDRAILS"
	| "APPROVAL_NOT_FOUND"
	| "APPROVAL_NOT_PENDING"
	| "APPROVAL_EXPIRED"
	| "NOT_AN_APPROVER"
	| "SELF_APPROVAL"
	| "NOT_THE_REQUESTER"
	| "NOTHING_TO_APPROVE"
	| "APPROVAL_STALE";

export class GuardrailsError extends Error {
	readonly code: GuardrailsErrorCode;

	constructor(code: GuardrailsErrorCode, message: string) {
		super(message);
		this.name = "GuardrailsError";
		this.code = code;
	}
}

const ID = /^[a-z][a-z0-9_-]{0,63}$/;
/** An attribute or context key: one path segment, no dots. */
const SEGMENT = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Core Rolebook's grammar for resource and subject type names. */
export const TYPE_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
export const UNSAFE: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);
const STATUSES: ReadonlySet<string> = new Set<GuardrailStatus>(["enforced", "monitor", "draft"]);
const EXACT_FIELDS: ReadonlySet<string> = new Set([
	"permission",
	"action",
	"resource.type",
	"resource.id",
	"subject.type",
	"subject.id",
	"principal",
]);
const PREFIX_FIELDS = ["resource.attributes.", "subject.attributes.", "scope.", "context."];
const OPERATORS: ReadonlySet<string> = new Set<GuardrailOperator>([
	"isAnyOf",
	"isNoneOf",
	"matches",
	"notMatches",
	"exists",
	"notExists",
	"lessThan",
	"greaterThan",
]);

function invalid(path: string, message: string): never {
	throw new GuardrailsError("INVALID_GUARDRAILS", `${path}: ${message}`);
}

/**
 * A fresh copy of a plain object's own data properties, each read exactly once. Every later check
 * reads the copy, so a getter cannot answer differently to validation and to the result.
 */
function record(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		invalid(path, "must be an object");
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) invalid(path, "must be a plain object");
	let raw: Record<string, unknown>;
	try {
		raw = dataRecord(value, keys.length + 1);
	} catch (error) {
		return invalid(path, (error as SnapshotError).message);
	}
	for (const key of Object.keys(raw))
		if (!keys.includes(key)) invalid(path, `unknown key "${key}"`);
	return raw;
}

/** A fresh dense copy of an array's entries, each read once. Holes and accessors are refused. */
function list(value: unknown, path: string, max: number, min = 0): readonly unknown[] {
	if (!Array.isArray(value)) invalid(path, "must be an array");
	let entries: unknown[];
	try {
		entries = dataArray(value, max);
	} catch (error) {
		const failure = error as SnapshotError;
		return invalid(
			path,
			failure.reason === "too_long" ? `allows at most ${max} entries` : failure.message,
		);
	}
	// Both bounds are checked on the copy that is compiled, never on a separate read.
	if (entries.length < min) invalid(path, `needs at least ${min} entr${min === 1 ? "y" : "ies"}`);
	return entries;
}

function text(value: unknown, path: string, max: number = GUARDRAIL_LIMITS.text): string {
	if (typeof value !== "string" || value.trim().length === 0)
		invalid(path, "must be a non-empty string");
	if (value.length > max) invalid(path, `allows at most ${max} characters`);
	return value;
}

function id(value: unknown, path: string): string {
	if (typeof value !== "string" || !ID.test(value))
		invalid(path, "must be a lowercase ID such as prod-deploys");
	return value;
}

function ref(value: unknown, path: string): { type: string; id: string } {
	const raw = record(value, path, ["type", "id"]);
	if (typeof raw.type !== "string" || !TYPE_NAME.test(raw.type) || UNSAFE.has(raw.type))
		invalid(`${path}.type`, "is invalid");
	if (typeof raw.id !== "string" || raw.id.length === 0 || raw.id.length > GUARDRAIL_LIMITS.refId)
		invalid(`${path}.id`, "is invalid");
	return Object.freeze({ type: raw.type, id: raw.id });
}

function ttl(value: unknown, path: string): number {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < GUARDRAIL_LIMITS.minTtlSeconds ||
		value > GUARDRAIL_LIMITS.maxTtlSeconds
	)
		invalid(
			path,
			`must be whole seconds between ${GUARDRAIL_LIMITS.minTtlSeconds} and ${GUARDRAIL_LIMITS.maxTtlSeconds}`,
		);
	return value;
}

/** True for a field name a condition may read. */
export function isGuardrailField(value: unknown): boolean {
	if (typeof value !== "string") return false;
	if (EXACT_FIELDS.has(value)) return true;
	const prefix = PREFIX_FIELDS.find((candidate) => value.startsWith(candidate));
	if (!prefix) return false;
	const rest = value.slice(prefix.length);
	return (prefix === "scope." ? TYPE_NAME : SEGMENT).test(rest) && !UNSAFE.has(rest);
}

function scalar(value: unknown, path: string): GuardrailScalar {
	if (typeof value === "string") {
		if (value.length > GUARDRAIL_LIMITS.text) invalid(path, "is too long");
		return value;
	}
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "boolean") return value;
	invalid(path, "must be a string, finite number or boolean");
}

function condition(value: unknown, path: string): GuardrailCondition {
	const raw = record(value, path, ["field", "operator", "values"]);
	if (!isGuardrailField(raw.field))
		invalid(`${path}.field`, `unknown field "${String(raw.field)}"`);
	const field = raw.field as GuardrailCondition["field"];
	if (typeof raw.operator !== "string" || !OPERATORS.has(raw.operator))
		invalid(`${path}.operator`, `unknown operator "${String(raw.operator)}"`);
	const operator = raw.operator as GuardrailOperator;
	if (operator === "exists" || operator === "notExists") {
		if ("values" in raw) invalid(`${path}.values`, `is not used by ${operator}`);
		return Object.freeze({ field, operator });
	}
	const values = list(raw.values, `${path}.values`, GUARDRAIL_LIMITS.values, 1).map(
		(entry, index) => scalar(entry, `${path}.values[${index}]`),
	);
	if (operator === "matches" || operator === "notMatches") {
		for (const [index, entry] of values.entries())
			if (typeof entry !== "string" || entry.length === 0)
				invalid(`${path}.values[${index}]`, "must be a non-empty pattern");
		return Object.freeze({ field, operator, values: Object.freeze(values as string[]) });
	}
	if (operator === "lessThan" || operator === "greaterThan") {
		if (values.length !== 1 || typeof values[0] !== "number")
			invalid(`${path}.values`, `${operator} takes exactly one number`);
		return Object.freeze({ field, operator, values: Object.freeze([values[0]] as [number]) });
	}
	return Object.freeze({
		field,
		operator: operator as "isAnyOf" | "isNoneOf",
		values: Object.freeze(values),
	});
}

function conditions(value: unknown, path: string, min: number): readonly GuardrailCondition[] {
	return Object.freeze(
		list(value, path, GUARDRAIL_LIMITS.conditions, min).map((entry, index) =>
			condition(entry, `${path}[${index}]`),
		),
	);
}

const EFFECT_KEYS: Readonly<Record<string, readonly string[]>> = {
	block: ["type", "message"],
	requireApproval: ["type", "approvers", "requestTtlSeconds", "grantTtlSeconds"],
	notify: ["type", "target"],
};

function parseEffect(value: unknown, path: string): GuardrailEffect {
	const raw = record(value, path, [
		"type",
		"message",
		"approvers",
		"requestTtlSeconds",
		"grantTtlSeconds",
		"target",
	]);
	const kind = raw.type;
	const allowed =
		typeof kind === "string" && Object.hasOwn(EFFECT_KEYS, kind) ? EFFECT_KEYS[kind] : undefined;
	if (!allowed) return invalid(`${path}.type`, "must be block, requireApproval or notify");
	for (const key of Object.keys(raw))
		if (!allowed.includes(key)) invalid(path, `unknown key "${key}"`);
	if (kind === "block") {
		return Object.freeze(
			raw.message === undefined
				? { type: "block" as const }
				: { type: "block" as const, message: text(raw.message, `${path}.message`) },
		);
	}
	if (kind === "requireApproval") {
		const approvers = list(raw.approvers, `${path}.approvers`, GUARDRAIL_LIMITS.approvers, 1).map(
			(entry, index) => ref(entry, `${path}.approvers[${index}]`),
		);
		const keys = new Set(approvers.map((entry) => `${entry.type}:${entry.id}`));
		if (keys.size !== approvers.length) invalid(`${path}.approvers`, "repeats an approver");
		return Object.freeze({
			type: "requireApproval" as const,
			approvers: Object.freeze(approvers),
			requestTtlSeconds: ttl(raw.requestTtlSeconds, `${path}.requestTtlSeconds`),
			grantTtlSeconds: ttl(raw.grantTtlSeconds, `${path}.grantTtlSeconds`),
		});
	}
	return Object.freeze({ type: "notify" as const, target: text(raw.target, `${path}.target`) });
}

function exception(value: unknown, path: string): GuardrailException {
	const raw = record(value, path, ["id", "label", "enabled", "when", "notify"]);
	if (typeof raw.enabled !== "boolean") invalid(`${path}.enabled`, "must be a boolean");
	return Object.freeze({
		id: id(raw.id, `${path}.id`),
		...(raw.label === undefined ? {} : { label: text(raw.label, `${path}.label`) }),
		enabled: raw.enabled,
		when: conditions(raw.when, `${path}.when`, 1),
		...(raw.notify === undefined ? {} : { notify: text(raw.notify, `${path}.notify`) }),
	});
}

function policy(value: unknown, path: string): GuardrailPolicy {
	const raw = record(value, path, [
		"id",
		"name",
		"description",
		"status",
		"revision",
		"when",
		"effect",
		"except",
	]);
	if (typeof raw.status !== "string" || !STATUSES.has(raw.status))
		invalid(`${path}.status`, "must be enforced, monitor or draft");
	if (
		raw.revision !== undefined &&
		(typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 1)
	)
		invalid(`${path}.revision`, "must be a positive integer");
	const except =
		raw.except === undefined
			? undefined
			: list(raw.except, `${path}.except`, GUARDRAIL_LIMITS.exceptions).map((entry, index) =>
					exception(entry, `${path}.except[${index}]`),
				);
	if (except && new Set(except.map((entry) => entry.id)).size !== except.length)
		invalid(`${path}.except`, "repeats an exception ID");
	return Object.freeze({
		id: id(raw.id, `${path}.id`),
		name: text(raw.name, `${path}.name`),
		...(raw.description === undefined
			? {}
			: {
					description: text(raw.description, `${path}.description`, GUARDRAIL_LIMITS.description),
				}),
		status: raw.status as GuardrailStatus,
		...(raw.revision === undefined ? {} : { revision: raw.revision as number }),
		when: conditions(raw.when, `${path}.when`, 1),
		effect: parseEffect(raw.effect, `${path}.effect`),
		// An empty exception list means the same as none, so it is dropped and digests agree.
		...(except === undefined || except.length === 0 ? {} : { except: Object.freeze(except) }),
	});
}

/** Validate one policy on its own, for editors that save drafts one at a time. */
export function defineGuardrailPolicy(value: unknown): GuardrailPolicy {
	return policy(value, "policy");
}

/**
 * Validate a guardrail set and return a frozen copy. Throws `GuardrailsError` with code
 * `INVALID_GUARDRAILS` and the path of the first problem.
 */
export function defineGuardrails(value: unknown): GuardrailSet {
	const raw = record(value, "guardrails", ["format", "policies"]);
	if (raw.format !== GUARDRAILS_FORMAT)
		invalid("guardrails.format", `must be "${GUARDRAILS_FORMAT}"`);
	const policies = list(raw.policies, "guardrails.policies", GUARDRAIL_LIMITS.policies).map(
		(entry, index) => policy(entry, `guardrails.policies[${index}]`),
	);
	if (new Set(policies.map((entry) => entry.id)).size !== policies.length)
		invalid("guardrails.policies", "repeats a policy ID");
	return Object.freeze({ format: GUARDRAILS_FORMAT, policies: Object.freeze(policies) });
}

/**
 * Deterministic JSON for a validated document: object keys sorted by UTF-16 code unit, arrays in
 * order, no whitespace. Validated documents hold only plain objects, arrays, strings, finite
 * numbers and booleans.
 */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map(
				(key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
			)
			.join(",")}}`;
	return JSON.stringify(value);
}

/**
 * `sha256:` + hex over the canonical JSON of a validated set. Object key order does not change
 * the digest and an empty `except` list equals none; the order of array entries (policies,
 * conditions, values, approvers, exceptions) is significant.
 */
export function guardrailsDigest(set: GuardrailSet): string {
	const canonical = canonicalJson(defineGuardrails(set));
	return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}
