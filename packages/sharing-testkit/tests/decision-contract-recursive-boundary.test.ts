/**
 * ROLEBOOK-72 `rolebook/decision-contract/v1` and capability `core.recursive-ancestry/1`: an
 * intentional, versioned grammar extension, not a narrowing of v1
 * (docs/decision-contract/CONTRACT_V1.md, "Versioned extension: core.recursive-ancestry/1").
 *
 * v1 is normative for `recursive`: C2 gives a resource definition its actions and an optional
 * parent, and C36 makes any extra inner policy member Core's to reject as `policy_rejected` (W15).
 * So v1 requires a policy whose resource definition spells `recursive` to be `policy_rejected`.
 * Core with `core.recursive-ancestry/1` intentionally accepts `recursive: true`. That is a
 * different answer for a class of inputs v1 rejected; it is not old-domain decision equivalence.
 *
 * What the extension preserves, and this file pins over the committed bytes:
 * - every input v1 admitted (no definition spells `recursive`) keeps its v1 answer; every frozen
 *   v1 vector and probe keeps its expectation (checked against the extended Core by
 *   `decision-contract-conformance.test.ts`);
 * - no v1 vector spells `recursive`, and the only two v1 checks with a same-type ancestor step are
 *   refusals under unflagged policies, which the extension leaves unchanged (RA-14).
 *
 * The historical v1 rule is not re-executed by a legacy evaluator here: there is none. The v1
 * expectation is derived from the verbatim v1 statements, and the extended Core's different answer
 * is asserted beside it as the documented, intentional difference. The v1 corpus is never relabelled
 * as supporting `recursive`, and no recursive vector is added to it.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalPolicyJson, createAuthorizer, PolicyError } from "@rolebook/core";
import {
	DECISION_CONTRACT_ID,
	decodeContractBytes,
	isJsonObject,
} from "../prototypes/decision-contract/decoder.js";
import { evaluateContractBytes } from "../prototypes/decision-contract/evaluate.js";

const DIRECTORY = join(import.meta.dir, "../fixtures/decision-contract-v1");
const CORE = { createAuthorizer, canonicalPolicyJson, PolicyError };

function definitions(policy: unknown): Record<string, unknown>[] {
	if (!isJsonObject(policy) || !isJsonObject(policy.resources)) return [];
	return Object.values(policy.resources).filter(isJsonObject);
}

function typeOf(value: unknown): unknown {
	return isJsonObject(value) ? value.type : undefined;
}

/** The v1 statements that decide a policy spelling `recursive`, verbatim from statements.json. */
const V1_RULE: Readonly<Record<string, string>> = {
	C2: "There are 1-128 resource types; each has 1-128 distinct safe-name actions and an optional declared parent; parent chains are acyclic with at most 16 ancestors.",
	C36: "Extra inner members are Core's to reject: policy (policy_rejected), binding and request (INVALID_REQUEST), resource and ref (RESOURCE_MISMATCH), assignment and scope (INVALID_ASSIGNMENT), subject (INVALID_SUBJECT).",
	W15: "A PolicyError thrown while compiling or canonicalizing the policy is the outcome policy_rejected, with no subcode. Core's PolicyError.code is not projected in v1 and no code is read from messages.",
};

test("the historical v1 statements are unchanged", () => {
	const index = JSON.parse(readFileSync(join(DIRECTORY, "statements.json"), "utf8")) as {
		statements: { id: string; text: string }[];
	};
	const texts = Object.fromEntries(index.statements.map(({ id, text }) => [id, text]));
	for (const id of ["C2", "C36", "W15"])
		expect({ id, text: texts[id] }).toEqual({ id, text: V1_RULE[id] });
});

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const folderPolicy = (folder: Record<string, unknown>) => ({
	resources: { folder, document: { parent: "folder", actions: ["read"] } },
	roles: {
		viewer: { scope: "folder", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});

test("v1 requires policy_rejected for `recursive: true`; the extension intentionally accepts it", () => {
	const flagged = folderPolicy({ actions: ["read"], recursive: true });
	const bytes = encode({ contract: DECISION_CONTRACT_ID, policy: flagged });
	// The wire layer admits it: the envelope is well formed, so Core decides (W12, W13).
	expect(decodeContractBytes(bytes).ok).toBe(true);
	// v1 (C2 + C36 + W15): a resource definition with a member other than actions and parent is
	// an extra inner policy member, so the historical answer is a policy rejection.
	const historicalV1 = { outcome: "policy_rejected" };
	// core.recursive-ancestry/1: the extended Core accepts the flag and canonicalizes it.
	const extended = evaluateContractBytes(CORE, bytes);
	expect(extended).toMatchObject({ outcome: "canonical" });
	expect(extended).not.toEqual(historicalV1);
	expect(extended.outcome === "canonical" ? extended.json : "").toContain('"recursive":true');
});

test("every other spelling of the flag is still rejected, as v1 requires", () => {
	for (const value of [false, "true", 1, null, {}])
		expect(
			evaluateContractBytes(
				CORE,
				encode({
					contract: DECISION_CONTRACT_ID,
					policy: folderPolicy({ actions: ["read"], recursive: value }),
				}),
			),
		).toEqual({ outcome: "policy_rejected" });
	expect(
		evaluateContractBytes(
			CORE,
			encode({
				contract: DECISION_CONTRACT_ID,
				policy: folderPolicy({ actions: ["read"], repeat: "self" }),
			}),
		),
	).toEqual({ outcome: "policy_rejected" });
});

test("a v1-admitted policy keeps its v1 decision for a same-type chain", () => {
	const check = (folder: Record<string, unknown>) =>
		evaluateContractBytes(
			CORE,
			encode({
				contract: DECISION_CONTRACT_ID,
				policy: folderPolicy(folder),
				binding: { subject: { type: "user", id: "u" }, assignments: [] },
				resource: {
					ref: { type: "document", id: "d" },
					ancestors: [
						{ type: "folder", id: "f2" },
						{ type: "folder", id: "f1" },
					],
					attributes: {},
				},
				request: { permission: "document:read" },
			}),
		);
	// Unflagged, as in v1: the second folder is not the declared parent type.
	expect(check({ actions: ["read"] })).toEqual({
		outcome: "decision",
		allowed: false,
		code: "RESOURCE_MISMATCH",
		matched: null,
	});
	// Flagged: v1 had no decision here at all (the policy was rejected); the extension decides.
	expect(check({ actions: ["read"], recursive: true })).toMatchObject({
		outcome: "decision",
		allowed: false,
		code: "NOT_GRANTED",
	});
});

/**
 * Scans the v1 wires named by `entries`, in code-unit order of name. `readdirSync` order is
 * filesystem-dependent (sorted on APFS, hash order on ext4), so the scan sorts at this boundary
 * and its findings do not depend on how the directory was enumerated.
 */
function scanWires(entries: readonly string[]) {
	const wires = entries.filter((name) => name.endsWith(".wire")).sort();
	let decoded = 0;
	let resourceDefinitions = 0;
	let chainsRead = 0;
	const spelled: string[] = [];
	const sameTypeSteps: string[] = [];
	for (const name of wires) {
		const bytes = new Uint8Array(readFileSync(join(DIRECTORY, name)));
		// A vector that does not decode never reaches Core, so it cannot reach the extension.
		if (bytes.includes(0x72) && new TextDecoder().decode(bytes).includes('"recursive"'))
			spelled.push(name);
		const result = decodeContractBytes(bytes);
		if (!result.ok) continue;
		decoded += 1;
		for (const definition of definitions(result.envelope.policy)) {
			resourceDefinitions += 1;
			if (Object.hasOwn(definition, "recursive")) spelled.push(name);
		}
		if (result.envelope.kind !== "check") continue;
		const { resource } = result.envelope;
		if (!Array.isArray(resource.ancestors)) continue;
		chainsRead += 1;
		const levels = [typeOf(resource.ref), ...resource.ancestors.map(typeOf)];
		for (let index = 1; index < levels.length; index += 1)
			if (typeof levels[index] === "string" && levels[index] === levels[index - 1])
				sameTypeSteps.push(`${name} at ancestor ${index - 1}`);
	}
	return { wires, decoded, resourceDefinitions, chainsRead, spelled, sameTypeSteps };
}

test("no v1 vector spells `recursive`; same-type steps are refusals under unflagged policies", () => {
	const { wires, decoded, resourceDefinitions, chainsRead, spelled, sameTypeSteps } = scanWires(
		readdirSync(DIRECTORY),
	);
	expect(wires.length).toBe(1710);
	expect(spelled).toEqual([]);
	// Two v1 vectors do step to an ancestor of the same type. Their policies spell no flag, so the
	// step is "not the declared parent type" exactly as before (RA-14), and v1 expects a refusal.
	expect(sameTypeSteps).toEqual([
		"lim-ancestry-17-resource.wire at ancestor 16",
		"v-resource-type-mismatch.wire at ancestor 0",
	]);
	const manifest = JSON.parse(readFileSync(join(DIRECTORY, "manifest.json"), "utf8")) as {
		vectors: { id: string; expect: unknown }[];
	};
	for (const id of ["lim-ancestry-17-resource", "v-resource-type-mismatch"])
		expect(manifest.vectors.find((vector) => vector.id === id)?.expect).toEqual({
			outcome: "decision",
			allowed: false,
			code: "RESOURCE_MISMATCH",
		});
	// The scan saw the corpus, not an empty directory.
	expect(decoded).toBeGreaterThan(1500);
	expect(resourceDefinitions).toBeGreaterThan(decoded);
	expect(chainsRead).toBeGreaterThan(1000);
});

test("the corpus scan does not depend on directory enumeration order", () => {
	// CI's ext4 runner listed lim-ancestry-17-resource after v-resource-type-mismatch; replay a
	// reversed enumeration so the scan is checked against an order APFS never produces.
	const entries = readdirSync(DIRECTORY);
	const reversed = [...entries].sort().reverse();
	expect(reversed.indexOf("v-resource-type-mismatch.wire")).toBeLessThan(
		reversed.indexOf("lim-ancestry-17-resource.wire"),
	);
	expect(scanWires(reversed)).toEqual(scanWires(entries));
});
