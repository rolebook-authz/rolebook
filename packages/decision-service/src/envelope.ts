import type { P1Value } from "@rolebook/scalars-p1";
import { CONTRACT, MAX_BATCH_ITEMS, SCALAR_PROFILE, SEMANTIC_PROFILE } from "./constants.js";
import {
	closedKeys,
	fieldPath,
	frozenRef,
	isObject,
	ITEM_ID,
	refValue,
	safeName,
	sameRef,
	type P1Object,
} from "./grammar.js";
import type { DeploymentRecord, GrantRecord } from "./registry.js";
import type { ErrorCode, Ref } from "./types.js";

export interface ParsedCheck {
	readonly subject: Ref;
	readonly resource: Ref;
	readonly action: string;
	readonly field: string | undefined;
}

export interface ParsedItem {
	/** Present only for batch items. */
	readonly id: string | undefined;
	readonly check: ParsedCheck;
}

export type Preflight =
	| { readonly ok: true; readonly items: readonly ParsedItem[] }
	| { readonly ok: false; readonly error: ErrorCode };

const HEADER_KEYS = ["contract", "semanticProfile", "scalarProfile", "model", "freshness"];

function refuse(error: ErrorCode): Preflight {
	return { ok: false, error };
}

function parseCheck(value: unknown): ParsedCheck | undefined {
	if (!isObject(value) || !closedKeys(value, ["subject", "resource", "action"], ["field"]))
		return undefined;
	const { subject, resource, action } = value;
	if (!refValue(subject) || !refValue(resource) || !safeName(action)) return undefined;
	const hasField = Object.hasOwn(value, "field");
	const field = value["field"];
	if (hasField && !fieldPath(field)) return undefined;
	return Object.freeze({
		subject: frozenRef(subject),
		resource: frozenRef(resource),
		action,
		field: hasField ? (field as string) : undefined,
	});
}

/** Missing or non-string discriminant is malformed; an unknown string is the named error. */
function discriminant(
	value: unknown,
	expected: string,
	unsupported: ErrorCode,
): ErrorCode | undefined {
	if (!isObject(value) || typeof value["kind"] !== "string") return "malformed_input";
	if (value["kind"] !== expected) return unsupported;
	return undefined;
}

/**
 * Whole-envelope preflight in the normative order: object and version/profile string types;
 * supported profile values; `model.kind`; `freshness.kind`; every closed envelope and item shape
 * and id uniqueness in input order; bound-subject authorization of every item; then the pinned
 * policy's vocabulary in input order. No authority is loaded before this passes.
 */
export function preflight(
	value: P1Value,
	batch: boolean,
	grant: GrantRecord,
	deployment: DeploymentRecord,
): Preflight {
	if (!isObject(value)) return refuse("malformed_input");
	const envelope: P1Object = value;
	const { contract, semanticProfile, scalarProfile } = envelope;
	if (
		typeof contract !== "string" ||
		typeof semanticProfile !== "string" ||
		typeof scalarProfile !== "string"
	)
		return refuse("malformed_input");
	if (
		contract !== CONTRACT ||
		semanticProfile !== SEMANTIC_PROFILE ||
		scalarProfile !== SCALAR_PROFILE
	)
		return refuse("unsupported_profile");
	const model = discriminant(envelope["model"], "current", "unsupported_model");
	if (model !== undefined) return refuse(model);
	const freshness = discriminant(envelope["freshness"], "captured_inputs", "unsupported_freshness");
	if (freshness !== undefined) return refuse(freshness);
	if (
		!closedKeys(envelope["model"] as P1Object, ["kind"]) ||
		!closedKeys(envelope["freshness"] as P1Object, ["kind"]) ||
		!closedKeys(envelope, [...HEADER_KEYS, batch ? "checks" : "check"])
	)
		return refuse("malformed_input");

	const items: ParsedItem[] = [];
	if (batch) {
		const checks = envelope["checks"];
		if (!Array.isArray(checks) || checks.length < 1 || checks.length > MAX_BATCH_ITEMS)
			return refuse("malformed_input");
		const ids = new Set<string>();
		for (const entry of checks) {
			if (!isObject(entry) || !closedKeys(entry, ["id", "check"])) return refuse("malformed_input");
			const id = entry["id"];
			if (typeof id !== "string" || !ITEM_ID.test(id) || ids.has(id))
				return refuse("malformed_input");
			ids.add(id);
			const check = parseCheck(entry["check"]);
			if (check === undefined) return refuse("malformed_input");
			items.push({ id, check });
		}
	} else {
		const check = parseCheck(envelope["check"]);
		if (check === undefined) return refuse("malformed_input");
		items.push({ id: undefined, check });
	}

	const bound = grant.boundSubject;
	if (bound !== undefined && items.some((item) => !sameRef(item.check.subject, bound)))
		return refuse("forbidden");

	for (const item of items) {
		const actions = deployment.vocabulary.get(item.check.resource.type);
		if (actions === undefined || !actions.has(item.check.action)) return refuse("malformed_input");
	}
	return { ok: true, items };
}
