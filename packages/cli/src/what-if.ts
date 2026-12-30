import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import type { AuthorizationDecision, AuthorizationRequest, RolebookPolicy } from "@rolebook/core";
import { parseRfc3339, parseStrictJson } from "@rolebook/http";
import { usage } from "./args.js";
import { loadCore } from "./core.js";
import { CliError } from "./io.js";
import { plain } from "./output.js";
import {
	type GuardrailSimulation,
	type GuardrailsPeer,
	loadGuardrails,
	loadMigrate,
	type MigratePeer,
	type ShadowReportShape,
} from "./peers.js";
import { loadPolicy } from "./policy-file.js";
import { formatRef, parseExpiry } from "./refs.js";

/** The report's format label. A change to its shape changes the label. */
export const WHAT_IF_FORMAT = "rolebook.what-if/1";

/** Every input file is read whole, so each is capped, like a policy file. */
export const MAX_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_CHECKS = 10_000;
export const MAX_DECISION_RECORDS = 100_000;
export const MAX_SHADOW_INPUTS = 100_000;
const MAX_SHADOW_SAMPLES = 10_000;
const DEFAULT_SHADOW_SAMPLES = 100;

const DECISION_CODES: ReadonlySet<string> = new Set([
	"ALLOWED",
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
	"EXPLICIT_DENY",
	"NOT_GRANTED",
	"APPROVED",
	"BLOCKED",
	"APPROVAL_REQUIRED",
	"GUARDRAIL_ERROR",
]);
const DROPPED: ReadonlySet<string> = new Set([
	"subjectAttributes",
	"resourceAttributes",
	"context",
	"principals",
]);
const DISPOSED: readonly string[] = [
	"false_allow",
	"false_deny",
	"noncomparable",
	"rolebook_error_legacy_allow",
	"rolebook_error_legacy_deny",
];
const RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** Refusals that mean the check itself is malformed for that policy, never a decision about it. */
const STRUCTURAL: ReadonlySet<string> = new Set([
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
]);
/** Every code Core denies with. */
const CORE_DENIALS: ReadonlySet<string> = new Set([...STRUCTURAL, "EXPLICIT_DENY", "NOT_GRANTED"]);
export const MAX_IMPACT_CHANGES = 100_000;
export const MAX_IMPACT_UNEVALUABLE = 10_000;
const SERVER_DIGEST = /^sha256:[0-9a-f]{64}$/;
const UNEVALUABLE_REASONS = ["SUBJECT_INELIGIBLE", "RESOURCE_NOT_FOUND"] as const;
const PREVIEW_FAILURES: ReadonlySet<string> = new Set([
	"PREVIEW_TOO_LARGE",
	"INVALID_PREVIEW_INPUT",
	"VERSION_NOT_FOUND",
	"VERSION_CORRUPT",
	"DEFINITION_INCOMPATIBLE",
]);

type Plain = Record<string, unknown>;

function invalid(message: string): CliError {
	return new CliError("INPUT_INVALID", message);
}

function isPlain(value: unknown): value is Plain {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * `value` as an object whose keys are all in `allowed` and include every `required` one. JSON
 * parsing gives plain objects, so no accessor can run.
 */
function record(
	value: unknown,
	where: string,
	allowed: readonly string[],
	required: readonly string[] = allowed,
): Plain {
	if (!isPlain(value)) throw invalid(`${where} must be an object`);
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw invalid(`${where} has an unknown key ${JSON.stringify(key)}`);
	}
	for (const key of required) {
		if (!Object.hasOwn(value, key)) throw invalid(`${where} needs ${key}`);
	}
	return value;
}

function list(value: unknown, where: string, max: number): readonly unknown[] {
	if (!Array.isArray(value)) throw invalid(`${where} must be an array`);
	if (value.length > max) throw invalid(`${where} has more than ${max} entries`);
	return value;
}

function text(value: unknown, where: string, max: number): string {
	if (typeof value !== "string" || value.length === 0 || value.length > max) {
		throw invalid(`${where} must be a string of 1 to ${max} characters`);
	}
	return value;
}

function integer(value: unknown, where: string, min: number, max: number): number {
	if (
		!Number.isSafeInteger(value) ||
		Object.is(value, -0) ||
		(value as number) < min ||
		(value as number) > max
	) {
		throw invalid(`${where} must be a whole number from ${min} to ${max}`);
	}
	return value as number;
}

function refValue(value: unknown, where: string): void {
	const ref = record(value, where, ["type", "id"]);
	text(ref.type, `${where}.type`, 128);
	text(ref.id, `${where}.id`, 128);
}

function bag(value: unknown, where: string): void {
	if (!isPlain(value)) throw invalid(`${where} must be an object`);
}

/**
 * Reads one JSON input: a regular file named `.json`, at most 4 MiB, valid UTF-8, parsed strictly
 * so a repeated key is refused rather than read as its last value. A FIFO or a device is refused
 * without being read.
 */
export async function readJsonFile(path: string, cwd: string): Promise<unknown> {
	const absolute = resolve(cwd, path);
	if (extname(absolute).toLowerCase() !== ".json") throw invalid(`${path}: use a .json file`);
	let info;
	try {
		info = await stat(absolute);
	} catch {
		throw new CliError("INPUT_NOT_FOUND", `No file at ${path}`);
	}
	if (!info.isFile()) throw new CliError("INPUT_NOT_FOUND", `${path} is not a file`);
	// Non-blocking, so a file swapped for a FIFO after the check cannot hold the command open.
	let handle;
	try {
		handle = await open(absolute, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	} catch {
		throw new CliError("INPUT_NOT_FOUND", `${path} could not be read`);
	}
	try {
		const opened = await handle.stat();
		if (!opened.isFile()) throw new CliError("INPUT_NOT_FOUND", `${path} is not a file`);
		if (opened.size > MAX_INPUT_BYTES) throw invalid(`${path} is larger than 4 MiB`);
		let content: string;
		try {
			content = new TextDecoder("utf-8", { fatal: true }).decode(await handle.readFile());
		} catch {
			throw invalid(`${path} is not UTF-8 text`);
		}
		const parsed = parseStrictJson(content);
		if (!parsed.ok) throw invalid(`${path} is not valid JSON, or repeats a key`);
		return parsed.value;
	} finally {
		await handle.close();
	}
}

function outside(relativePath: string): boolean {
	return (
		relativePath === "" ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	);
}

/**
 * A path an agent named, checked before anything is read: relative, inside `cwd` both as written and
 * after every symbolic link is resolved, and naming a `.json` file at both ends. Returns the
 * resolved path, so the file read is the one checked. A module is never accepted, so an agent can
 * never make this server run code.
 */
export async function agentJsonPath(path: string, cwd: string): Promise<string> {
	const refuse = (reason: string) => new CliError("PATH_REFUSED", `${path}: ${reason}`);
	if (path.includes("\0") || isAbsolute(path) || win32.isAbsolute(path)) {
		throw refuse("give a path relative to the server's working directory");
	}
	if (extname(path).toLowerCase() !== ".json") throw refuse("only .json files are read");
	const lexical = resolve(cwd, path);
	if (outside(relative(cwd, lexical))) {
		throw refuse("the path leaves the server's working directory");
	}
	let root: string;
	let real: string;
	try {
		root = await realpath(cwd);
		real = await realpath(lexical);
	} catch {
		throw new CliError("INPUT_NOT_FOUND", `No file at ${path}`);
	}
	if (outside(relative(root, real))) {
		throw refuse("a link leads out of the server's working directory");
	}
	if (extname(real).toLowerCase() !== ".json")
		throw refuse("a link leads to a file that is not .json");
	return real;
}

/** The guardrail inputs, which go together: all four, or none. */
export interface GuardrailSources {
	readonly policy: string;
	readonly decisions: string;
	readonly since: Date;
	readonly until: Date;
}

/**
 * The guardrail group from its four optional values. `name` spells an input the way the caller
 * takes it (`--since` on the command line, `since` in a tool call). Some but not all is a usage
 * error, never a silently skipped section.
 */
export function guardrailSources(
	values: {
		readonly guardrail: string | undefined;
		readonly decisions: string | undefined;
		readonly since: string | undefined;
		readonly until: string | undefined;
	},
	name: (input: string) => string,
): GuardrailSources | undefined {
	const given = Object.entries(values).filter(([, value]) => value !== undefined);
	if (given.length === 0) return undefined;
	if (given.length !== 4) {
		throw usage(
			`${["guardrail", "decisions", "since", "until"].map(name).join(", ")} go together: give all four or none`,
		);
	}
	const time = (input: "since" | "until") => {
		try {
			return parseExpiry(values[input] as string, input);
		} catch {
			throw usage(
				`${name(input)} must be a real date (2026-11-01) or an RFC 3339 time (2026-11-01T00:00:00Z)`,
			);
		}
	};
	const since = time("since");
	const until = time("until");
	if (until.getTime() <= since.getTime()) {
		throw usage(`${name("until")} must be later than ${name("since")}`);
	}
	return {
		policy: values.guardrail as string,
		decisions: values.decisions as string,
		since,
		until,
	};
}

/** The offline policy comparison's inputs, which go together. */
export interface OfflineSources {
	readonly baseline: string;
	readonly candidate: string;
	readonly checks: string;
}

export interface WhatIfSources {
	readonly offline?: OfflineSources;
	/** A serialized `policies.previewImpact` result from your server. */
	readonly impact?: string;
	readonly guardrail?: GuardrailSources;
	/** Needs `offline`: the samples are compared with its candidate. */
	readonly shadow?: string;
}

/**
 * The offline trio from its three optional values: all three or none. `name` spells an input the
 * way the caller takes it.
 */
export function offlineSources(
	values: {
		readonly baseline: string | undefined;
		readonly candidate: string | undefined;
		readonly checks: string | undefined;
	},
	name: (input: string) => string,
): OfflineSources | undefined {
	const given = Object.values(values).filter((value) => value !== undefined);
	if (given.length === 0) return undefined;
	if (given.length !== 3) {
		throw usage(
			`${["baseline", "candidate", "checks"].map(name).join(", ")} go together: give all three or none`,
		);
	}
	return values as OfflineSources;
}

/** How the report reads its inputs: the command line reads any path, the MCP tool only safe ones. */
export interface WhatIfReaders {
	readonly policy: (path: string, side: "baseline" | "candidate") => Promise<RolebookPolicy>;
	readonly json: (path: string) => Promise<unknown>;
}

/** The optional peers, replaceable in tests. */
export interface WhatIfPeers {
	readonly guardrails?: () => Promise<GuardrailsPeer>;
	readonly migrate?: () => Promise<MigratePeer>;
}

interface Outcome {
	readonly allowed: boolean;
	readonly code: string;
}

interface Ref {
	readonly type: string;
	readonly id: string;
}

export interface PolicyChange {
	readonly index: number;
	readonly name?: string;
	readonly change: "gained" | "lost" | "code_changed";
	readonly subject: Ref;
	readonly permission: string;
	readonly resource: Ref;
	readonly field?: string;
	readonly before: Outcome;
	readonly after: Outcome;
}

export interface PolicySide {
	readonly path: string;
	readonly version: string | null;
	readonly digest: string;
}

export interface PolicySection {
	readonly status: "ok";
	readonly impact: boolean;
	readonly baseline: PolicySide;
	readonly candidate: PolicySide;
	readonly checks: number;
	readonly unchanged: number;
	readonly gained: number;
	readonly lost: number;
	readonly codeChanged: number;
	readonly changes: readonly PolicyChange[];
}

export interface Skipped {
	readonly status: "skipped";
	readonly impact: false;
	readonly reason: string;
}

export interface GuardrailSection {
	readonly status: "ok";
	readonly impact: boolean;
	readonly policy: string;
	readonly decisions: string;
	readonly tenantId: string;
	readonly since: string;
	readonly until: string;
	/** Records in the file outside the window, which were not replayed. */
	readonly outsideWindow: number;
	readonly simulation: GuardrailSimulation;
}

export interface ShadowSection {
	readonly status: "ok";
	readonly impact: boolean;
	readonly path: string;
	readonly report: ShadowReportShape;
	readonly cutover: {
		readonly ready: boolean;
		readonly blockers: readonly string[];
		readonly falseDenyBudget: number;
	};
}

export interface ImpactPreviewChange {
	readonly subject: Ref;
	readonly resource: Ref;
	readonly label: string;
	readonly permission: string;
	readonly before: Outcome;
	readonly after: Outcome;
}

export interface ImpactPreviewSection {
	readonly status: "ok";
	readonly impact: boolean;
	readonly path: string;
	readonly active: { readonly generation: string; readonly digest: string };
	readonly candidate: { readonly digest: string };
	/** True when the server evaluated named pairs; false for a sample. */
	readonly exhaustive: boolean;
	readonly summary: {
		readonly pairsEvaluated: number;
		readonly grantsGained: number;
		readonly grantsLost: number;
		readonly subjectsGaining: number;
		readonly subjectsLosing: number;
	};
	readonly changes: readonly ImpactPreviewChange[];
	readonly unevaluableCount: {
		readonly total: number;
		readonly SUBJECT_INELIGIBLE: number;
		readonly RESOURCE_NOT_FOUND: number;
	};
	readonly unevaluable: readonly {
		readonly subject: Ref;
		readonly resource?: Ref;
		readonly reason: (typeof UNEVALUABLE_REASONS)[number];
	}[];
	readonly customRolesLosingAvailability: readonly string[];
}

export interface WhatIfReport {
	readonly format: typeof WHAT_IF_FORMAT;
	/** True when any section found impact; the command then exits 1. */
	readonly impact: boolean;
	readonly policy: PolicySection | Skipped;
	readonly impactPreview: ImpactPreviewSection | Skipped;
	readonly guardrail: GuardrailSection | Skipped;
	readonly shadow: ShadowSection | Skipped;
}

interface Check {
	readonly name?: string;
	readonly request: AuthorizationRequest;
}

function readChecks(value: unknown, path: string): readonly Check[] {
	const file = record(value, path, ["checks"]);
	const entries = list(file.checks, `${path}: checks`, MAX_CHECKS);
	if (entries.length === 0) throw invalid(`${path}: checks is empty`);
	return entries.map((entry, index) => {
		const where = `${path}: checks[${index}]`;
		const check = record(entry, where, ["name", "request"], ["request"]);
		bag(check.request, `${where}.request`);
		return {
			...(check.name === undefined ? {} : { name: text(check.name, `${where}.name`, 200) }),
			request: check.request as unknown as AuthorizationRequest,
		};
	});
}

/** A fresh `{ type, id }` from a reference Core has already accepted. */
function refOf(value: unknown): Ref {
	const ref = value as Ref;
	return { type: ref.type, id: ref.id };
}

function outcome(decision: AuthorizationDecision): Outcome {
	return { allowed: decision.allowed, code: decision.code };
}

async function policySection(
	sources: OfflineSources,
	baseline: RolebookPolicy,
	candidate: RolebookPolicy,
	checks: readonly Check[],
): Promise<PolicySection> {
	const core = await loadCore();
	const digest = (policy: RolebookPolicy) =>
		createHash("sha256")
			.update(
				core.canonicalValueJson({
					version: policy.version ?? null,
					policy: core.canonicalPolicyJson(policy),
				}),
				"utf8",
			)
			.digest("hex");
	const side = (path: string, policy: RolebookPolicy): PolicySide => ({
		path,
		version: policy.version ?? null,
		digest: digest(policy),
	});
	const before = core.createAuthorizer(baseline);
	const after = core.createAuthorizer(candidate);
	const changes: PolicyChange[] = [];
	let gained = 0;
	let lost = 0;
	let codeChanged = 0;
	checks.forEach((check, index) => {
		const was = before.check(check.request);
		const now = after.check(check.request);
		// A check either policy cannot even read is a broken checks file, not "no impact": a typo
		// must never pass a gate. A role the candidate drops is refused here too, as UNKNOWN_ROLE.
		for (const [side, decision] of [
			["baseline", was],
			["candidate", now],
		] as const) {
			if (STRUCTURAL.has(decision.code)) {
				const name = check.name === undefined ? "" : ` (${JSON.stringify(check.name)})`;
				throw invalid(
					`${sources.checks}: check #${index}${name} is refused by the ${side} as ${decision.code}; fix the check, or remove it`,
				);
			}
		}
		if (was.allowed === now.allowed && was.code === now.code) return;
		const change = was.allowed === now.allowed ? "code_changed" : now.allowed ? "gained" : "lost";
		if (change === "gained") gained += 1;
		else if (change === "lost") lost += 1;
		else codeChanged += 1;
		const request = check.request as unknown as Plain;
		const resource = (request.resource as Plain).ref;
		changes.push({
			index,
			...(check.name === undefined ? {} : { name: check.name }),
			change,
			subject: refOf(request.subject),
			permission: now.permission,
			resource: refOf(resource),
			...(typeof request.field === "string" ? { field: request.field } : {}),
			before: outcome(was),
			after: outcome(now),
		});
	});
	return {
		status: "ok",
		impact: changes.length > 0,
		baseline: side(sources.baseline, baseline),
		candidate: side(sources.candidate, candidate),
		checks: checks.length,
		unchanged: checks.length - changes.length,
		gained,
		lost,
		codeChanged,
		changes,
	};
}

/** The most principals or ancestors `@rolebook/guardrails` records for one check. */
const RECORDED_REFS = 512;

function readDecisionRecord(value: unknown, where: string, tenantId: string): number {
	const entry = record(
		value,
		where,
		[
			"tenantId",
			"id",
			"at",
			"subject",
			"principals",
			"permission",
			"field",
			"resource",
			"context",
			"dropped",
			"coreAllowed",
			"code",
			"enforced",
			"monitored",
		],
		[
			"tenantId",
			"id",
			"at",
			"subject",
			"principals",
			"permission",
			"resource",
			"context",
			"coreAllowed",
			"code",
			"enforced",
			"monitored",
		],
	);
	if (entry.tenantId !== tenantId) throw invalid(`${where}.tenantId is not the file's tenantId`);
	text(entry.id, `${where}.id`, 256);
	const at = parseRfc3339(typeof entry.at === "string" ? entry.at : "");
	if (at === undefined) throw invalid(`${where}.at must be an RFC 3339 time`);
	if (typeof entry.coreAllowed !== "boolean")
		throw invalid(`${where}.coreAllowed must be true or false`);
	// Core denies a request that breaks its limits, and that denial is recorded with the values as
	// they were sent. The simulation skips it, so only the shape matters.
	const denied = !entry.coreAllowed;
	const sent = (value: unknown, at: string, max: number) => {
		if (!denied || typeof value !== "string") text(value, at, max);
	};
	const refs = denied ? RECORDED_REFS : 64;
	const subject = record(
		entry.subject,
		`${where}.subject`,
		["type", "id", "attributes"],
		["type", "id"],
	);
	sent(subject.type, `${where}.subject.type`, 128);
	sent(subject.id, `${where}.subject.id`, 128);
	if (subject.attributes !== undefined) bag(subject.attributes, `${where}.subject.attributes`);
	list(entry.principals, `${where}.principals`, refs).forEach((principal, index) =>
		refValue(principal, `${where}.principals[${index}]`),
	);
	sent(entry.permission, `${where}.permission`, 257);
	if (entry.field !== undefined) sent(entry.field, `${where}.field`, 512);
	const resource = record(entry.resource, `${where}.resource`, ["ref", "ancestors", "attributes"]);
	refValue(resource.ref, `${where}.resource.ref`);
	list(resource.ancestors, `${where}.resource.ancestors`, refs).forEach((ancestor, index) =>
		refValue(ancestor, `${where}.resource.ancestors[${index}]`),
	);
	bag(resource.attributes, `${where}.resource.attributes`);
	bag(entry.context, `${where}.context`);
	if (entry.dropped !== undefined) {
		for (const name of list(entry.dropped, `${where}.dropped`, DROPPED.size)) {
			if (!DROPPED.has(name as string)) throw invalid(`${where}.dropped names an unknown fact bag`);
		}
	}
	if (!DECISION_CODES.has(entry.code as string))
		throw invalid(`${where}.code is not a decision code`);
	// Guardrails can fail on either Core decision, so GUARDRAIL_ERROR goes with both.
	if (entry.code !== "GUARDRAIL_ERROR" && CORE_DENIALS.has(entry.code as string) !== denied)
		throw invalid(`${where}.code does not match coreAllowed`);
	for (const key of ["enforced", "monitored"] as const) {
		list(entry[key], `${where}.${key}`, 256).forEach((id, index) =>
			text(id, `${where}.${key}[${index}]`, 64),
		);
	}
	if (denied && [entry.enforced, entry.monitored].some((ids) => (ids as unknown[]).length > 0))
		throw invalid(`${where} lists guardrails for a check Core denied`);
	return at.getTime();
}

async function guardrailSection(
	sources: GuardrailSources,
	policy: unknown,
	decisions: unknown,
	peer: GuardrailsPeer,
): Promise<GuardrailSection> {
	const path = sources.decisions;
	const file = record(decisions, path, ["tenantId", "records"]);
	const tenantId = text(file.tenantId, `${path}: tenantId`, 128);
	const entries = list(file.records, `${path}: records`, MAX_DECISION_RECORDS);
	const since = sources.since.getTime();
	const until = sources.until.getTime();
	// Validated whole first: a malformed record anywhere fails the section, in the window or not.
	const timed = entries.map((entry, index) => ({
		entry,
		index,
		at: readDecisionRecord(entry, `${path}: records[${index}]`, tenantId),
	}));
	// The window a decision log reads: since <= at < until, oldest first, ties in file order.
	const window = timed
		.filter(({ at }) => at >= since && at < until)
		.sort((left, right) => left.at - right.at || left.index - right.index)
		.map(({ entry }) => entry);
	let simulation: GuardrailSimulation;
	try {
		simulation = peer.simulateGuardrail(policy, window, {
			since: sources.since,
			until: sources.until,
		});
	} catch (error) {
		const code = (error as { name?: unknown; code?: unknown } | null) ?? {};
		const detail =
			code.name === "GuardrailsError" && typeof code.code === "string" ? ` (${code.code})` : "";
		throw new CliError(
			"GUARDRAIL_INVALID",
			`${sources.policy} is not a valid guardrail policy${detail}`,
		);
	}
	return {
		status: "ok",
		impact: simulation.matched > 0,
		policy: sources.policy,
		decisions: path,
		tenantId,
		since: sources.since.toISOString(),
		until: sources.until.toISOString(),
		outsideWindow: entries.length - window.length,
		simulation: plain(simulation) as GuardrailSimulation,
	};
}

interface ShadowInput {
	readonly runId: string;
	readonly maxSamples: number;
	readonly samples: readonly Plain[];
	readonly falseDenyBudget: number;
	readonly dispositions: Readonly<Record<string, string>>;
	readonly explainedFalseAllows: readonly unknown[];
}

function readShadow(value: unknown, path: string): ShadowInput {
	const file = record(
		value,
		path,
		["runId", "maxSamples", "samples", "falseDenyBudget", "dispositions", "explainedFalseAllows"],
		["runId", "samples"],
	);
	if (typeof file.runId !== "string" || !RUN_ID.test(file.runId)) {
		throw invalid(`${path}: runId must be 1 to 128 letters, digits, dots, dashes or underscores`);
	}
	const maxSamples =
		file.maxSamples === undefined
			? DEFAULT_SHADOW_SAMPLES
			: integer(file.maxSamples, `${path}: maxSamples`, 1, MAX_SHADOW_SAMPLES);
	const samples = list(file.samples, `${path}: samples`, MAX_SHADOW_INPUTS).map((entry, index) => {
		const where = `${path}: samples[${index}]`;
		const sample = record(entry, where, ["request", "legacy", "comparability"]);
		bag(sample.request, `${where}.request`);
		bag(sample.comparability, `${where}.comparability`);
		if (sample.legacy !== "allow" && sample.legacy !== "deny" && sample.legacy !== "unknown") {
			throw invalid(`${where}.legacy must be "allow", "deny" or "unknown"`);
		}
		return sample;
	});
	const falseDenyBudget =
		file.falseDenyBudget === undefined
			? 0
			: integer(file.falseDenyBudget, `${path}: falseDenyBudget`, 0, Number.MAX_SAFE_INTEGER);
	const dispositions: Record<string, string> = {};
	if (file.dispositions !== undefined) {
		const given = record(file.dispositions, `${path}: dispositions`, DISPOSED, []);
		for (const [bucket, note] of Object.entries(given)) {
			dispositions[bucket] = text(note, `${path}: dispositions.${bucket}`, 2000);
		}
	}
	const explainedFalseAllows =
		file.explainedFalseAllows === undefined
			? []
			: list(file.explainedFalseAllows, `${path}: explainedFalseAllows`, MAX_SHADOW_SAMPLES).map(
					(entry, index) => {
						const where = `${path}: explainedFalseAllows[${index}]`;
						const acknowledgment = record(entry, where, ["runId", "policyDigest", "sampleId"]);
						text(acknowledgment.runId, `${where}.runId`, 128);
						text(acknowledgment.policyDigest, `${where}.policyDigest`, 64);
						integer(acknowledgment.sampleId, `${where}.sampleId`, 1, Number.MAX_SAFE_INTEGER);
						return acknowledgment;
					},
				);
	return {
		runId: file.runId,
		maxSamples,
		samples,
		falseDenyBudget,
		dispositions,
		explainedFalseAllows,
	};
}

function shadowSection(
	path: string,
	input: ShadowInput,
	candidate: RolebookPolicy,
	peer: MigratePeer,
): ShadowSection {
	try {
		return compareShadow(path, input, candidate, peer);
	} catch {
		// The peer's own message is not repeated: only that it refused the input.
		throw new CliError("SHADOW_INVALID", `${path}: the shadow comparison refused this input`);
	}
}

function compareShadow(
	path: string,
	input: ShadowInput,
	candidate: RolebookPolicy,
	peer: MigratePeer,
): ShadowSection {
	const comparison = peer.createShadowComparison({
		policy: candidate,
		maxSamples: input.maxSamples,
		runId: input.runId,
	});
	for (const sample of input.samples) {
		comparison.compare({
			request: sample.request as unknown as AuthorizationRequest,
			legacy: sample.legacy as "allow" | "deny" | "unknown",
			comparability: sample.comparability,
		});
	}
	const report = comparison.report();
	const cutover = peer.assessCutover({
		report,
		explainedFalseAllows: input.explainedFalseAllows,
		falseDenyBudget: input.falseDenyBudget,
		dispositions: input.dispositions,
	});
	const counts = report.counts;
	const mismatches =
		counts.false_allow +
		counts.false_deny +
		counts.rolebook_error_legacy_allow +
		counts.rolebook_error_legacy_deny;
	return {
		status: "ok",
		impact: mismatches > 0 || !cutover.ready,
		path,
		report: plain(report) as ShadowReportShape,
		cutover: {
			ready: cutover.ready,
			blockers: [...cutover.blockers],
			falseDenyBudget: input.falseDenyBudget,
		},
	};
}

function outcomeValue(value: unknown, where: string): Outcome {
	const entry = record(value, where, ["allowed", "code"]);
	if (typeof entry.allowed !== "boolean") throw invalid(`${where}.allowed must be true or false`);
	return { allowed: entry.allowed, code: text(entry.code, `${where}.code`, 64) };
}

function refRead(value: unknown, where: string): Ref {
	refValue(value, where);
	return refOf(value);
}

function counter(value: unknown, where: string): number {
	return integer(value, where, 0, Number.MAX_SAFE_INTEGER);
}

/**
 * The impact preview section from a serialized `policies.previewImpact` result. The result is
 * validated whole and its summary checked against its changes; a failed preview (`ok: false`) is an
 * error, never an empty section.
 */
function impactPreviewSection(value: unknown, path: string): ImpactPreviewSection {
	if (isPlain(value) && value.ok === false) {
		const failed = record(value, path, ["ok", "code"]);
		const code = PREVIEW_FAILURES.has(failed.code as string) ? ` (${failed.code as string})` : "";
		throw invalid(`${path}: the server's impact preview did not run${code}`);
	}
	const file = record(value, path, [
		"ok",
		"code",
		"active",
		"candidate",
		"exhaustive",
		"changes",
		"unevaluable",
		"summary",
		"customRolesLosingAvailability",
	]);
	if (file.ok !== true || file.code !== "PREVIEWED") {
		throw invalid(`${path}: ok must be true and code "PREVIEWED"`);
	}
	const digest = (input: unknown, where: string) => {
		if (typeof input !== "string" || !SERVER_DIGEST.test(input)) {
			throw invalid(`${where} must be a sha256: policy digest`);
		}
		return input;
	};
	const active = record(file.active, `${path}: active`, ["generation", "digest"]);
	const candidate = record(file.candidate, `${path}: candidate`, ["digest"]);
	if (typeof file.exhaustive !== "boolean")
		throw invalid(`${path}: exhaustive must be true or false`);
	const changes = list(file.changes, `${path}: changes`, MAX_IMPACT_CHANGES).map((entry, index) => {
		const where = `${path}: changes[${index}]`;
		const change = record(entry, where, [
			"subject",
			"resource",
			"label",
			"permission",
			"before",
			"after",
		]);
		const before = outcomeValue(change.before, `${where}.before`);
		const after = outcomeValue(change.after, `${where}.after`);
		if (before.allowed === after.allowed) throw invalid(`${where} does not change a decision`);
		return {
			subject: refRead(change.subject, `${where}.subject`),
			resource: refRead(change.resource, `${where}.resource`),
			label: text(change.label, `${where}.label`, 256),
			permission: text(change.permission, `${where}.permission`, 257),
			before,
			after,
		};
	});
	const unevaluable = list(file.unevaluable, `${path}: unevaluable`, MAX_IMPACT_UNEVALUABLE).map(
		(entry, index) => {
			const where = `${path}: unevaluable[${index}]`;
			const item = record(entry, where, ["subject", "resource", "reason"], ["subject", "reason"]);
			const reason = item.reason as (typeof UNEVALUABLE_REASONS)[number];
			if (!UNEVALUABLE_REASONS.includes(reason)) {
				throw invalid(`${where}.reason must be SUBJECT_INELIGIBLE or RESOURCE_NOT_FOUND`);
			}
			return {
				subject: refRead(item.subject, `${where}.subject`),
				...(item.resource === undefined
					? {}
					: { resource: refRead(item.resource, `${where}.resource`) }),
				reason,
			};
		},
	);
	const summary = record(file.summary, `${path}: summary`, [
		"pairsEvaluated",
		"grantsGained",
		"grantsLost",
		"subjectsGaining",
		"subjectsLosing",
	]);
	const counts = {
		pairsEvaluated: counter(summary.pairsEvaluated, `${path}: summary.pairsEvaluated`),
		grantsGained: counter(summary.grantsGained, `${path}: summary.grantsGained`),
		grantsLost: counter(summary.grantsLost, `${path}: summary.grantsLost`),
		subjectsGaining: counter(summary.subjectsGaining, `${path}: summary.subjectsGaining`),
		subjectsLosing: counter(summary.subjectsLosing, `${path}: summary.subjectsLosing`),
	};
	let gained = 0;
	const gaining = new Set<string>();
	const losing = new Set<string>();
	for (const { subject, after } of changes) {
		if (after.allowed) gained += 1;
		const subjects = after.allowed ? gaining : losing;
		subjects.add(JSON.stringify([subject.type, subject.id]));
	}
	if (
		counts.grantsGained !== gained ||
		counts.grantsLost !== changes.length - gained ||
		counts.subjectsGaining !== gaining.size ||
		counts.subjectsLosing !== losing.size
	) {
		throw invalid(`${path}: summary does not match its changes`);
	}
	const roles = list(
		file.customRolesLosingAvailability,
		`${path}: customRolesLosingAvailability`,
		MAX_IMPACT_UNEVALUABLE,
	).map((role, index) => {
		const where = `${path}: customRolesLosingAvailability[${index}]`;
		const name = text(role, where, 256);
		if (!name.startsWith("custom:")) throw invalid(`${where} must be a custom: role label`);
		return name;
	});
	const reasons = (reason: (typeof UNEVALUABLE_REASONS)[number]) =>
		unevaluable.filter((item) => item.reason === reason).length;
	return {
		status: "ok",
		// Pairs the server could not evaluate are unverified, so they count as impact too.
		impact: changes.length > 0 || unevaluable.length > 0 || roles.length > 0,
		path,
		active: {
			generation: text(active.generation, `${path}: active.generation`, 128),
			digest: digest(active.digest, `${path}: active.digest`),
		},
		candidate: { digest: digest(candidate.digest, `${path}: candidate.digest`) },
		exhaustive: file.exhaustive,
		summary: counts,
		changes,
		unevaluableCount: {
			total: unevaluable.length,
			SUBJECT_INELIGIBLE: reasons("SUBJECT_INELIGIBLE"),
			RESOURCE_NOT_FOUND: reasons("RESOURCE_NOT_FOUND"),
		},
		unevaluable,
		customRolesLosingAvailability: roles,
	};
}

/**
 * Builds the what-if report. Every input is read and validated before anything is evaluated, so a
 * malformed file fails the whole report rather than leaving a section out. The report holds no
 * clock reading and no random value: the same inputs give the same report, byte for byte.
 */
export async function buildWhatIf(
	sources: WhatIfSources,
	readers: WhatIfReaders,
	peers: WhatIfPeers = {},
): Promise<WhatIfReport> {
	if (sources.offline === undefined && sources.impact === undefined) {
		throw usage("Give a baseline, a candidate and checks, or an impact preview, or both");
	}
	if (sources.shadow !== undefined && sources.offline === undefined) {
		throw usage("The shadow comparison needs the baseline, candidate and checks");
	}
	// The peers first: a missing package is reported before any file is read.
	const guardrailRun =
		sources.guardrail === undefined
			? undefined
			: { sources: sources.guardrail, peer: await (peers.guardrails ?? loadGuardrails)() };
	const shadowRun =
		sources.shadow === undefined
			? undefined
			: { path: sources.shadow, peer: await (peers.migrate ?? loadMigrate)() };
	const offline = sources.offline;
	const offlineInput =
		offline === undefined
			? undefined
			: {
					baseline: await readers.policy(offline.baseline, "baseline"),
					candidate: await readers.policy(offline.candidate, "candidate"),
					checks: readChecks(await readers.json(offline.checks), offline.checks),
				};
	const impactPreview: ImpactPreviewSection | Skipped =
		sources.impact === undefined
			? { status: "skipped", impact: false, reason: "No server impact preview was given" }
			: impactPreviewSection(await readers.json(sources.impact), sources.impact);
	const guardrailInput =
		guardrailRun === undefined
			? undefined
			: {
					...guardrailRun,
					policy: await readers.json(guardrailRun.sources.policy),
					decisions: await readers.json(guardrailRun.sources.decisions),
				};
	const shadowInput =
		shadowRun === undefined
			? undefined
			: { ...shadowRun, input: readShadow(await readers.json(shadowRun.path), shadowRun.path) };

	const policy: PolicySection | Skipped =
		offline === undefined || offlineInput === undefined
			? {
					status: "skipped",
					impact: false,
					reason: "No baseline, candidate and sample checks were given",
				}
			: await policySection(
					offline,
					offlineInput.baseline,
					offlineInput.candidate,
					offlineInput.checks,
				);
	const guardrail: GuardrailSection | Skipped =
		guardrailInput === undefined
			? {
					status: "skipped",
					impact: false,
					reason: "No guardrail policy, decision records and window were given",
				}
			: await guardrailSection(
					guardrailInput.sources,
					guardrailInput.policy,
					guardrailInput.decisions,
					guardrailInput.peer,
				);
	const shadow: ShadowSection | Skipped =
		shadowInput === undefined || offlineInput === undefined
			? { status: "skipped", impact: false, reason: "No shadow comparison samples were given" }
			: shadowSection(
					shadowInput.path,
					shadowInput.input,
					offlineInput.candidate,
					shadowInput.peer,
				);
	return {
		format: WHAT_IF_FORMAT,
		impact: policy.impact || impactPreview.impact || guardrail.impact || shadow.impact,
		policy,
		impactPreview,
		guardrail,
		shadow,
	};
}

const MARK = { gained: "+", lost: "-", code_changed: "~" } as const;

/** The report as text lines, for a terminal. The caller escapes control characters. */
export function whatIfLines(report: WhatIfReport): string[] {
	const p = report.policy;
	const lines: string[] = [];
	if (p.status === "skipped") lines.push(`Policy impact: skipped. ${p.reason}.`);
	else {
		lines.push(
			`What if ${p.baseline.path} became ${p.candidate.path}`,
			"",
			`Policy impact: ${p.checks} checks, ${p.changes.length} changed (${p.gained} gained, ${p.lost} lost, ${p.codeChanged} with a new code)`,
			`  baseline ${p.baseline.version ?? "(no version)"}, digest ${p.baseline.digest.slice(0, 12)}`,
			`  candidate ${p.candidate.version ?? "(no version)"}, digest ${p.candidate.digest.slice(0, 12)}`,
		);
		for (const change of p.changes) {
			const name = change.name === undefined ? "" : ` ${change.name}`;
			const field = change.field === undefined ? "" : ` (field ${change.field})`;
			lines.push(
				`  ${MARK[change.change]} #${change.index}${name}: ${formatRef(change.subject)} ${change.permission} on ${formatRef(change.resource)}${field}: ${change.before.code} → ${change.after.code}`,
			);
		}
	}
	lines.push("");
	const ip = report.impactPreview;
	if (ip.status === "skipped") lines.push(`Server impact preview: skipped. ${ip.reason}.`);
	else {
		const sum = ip.summary;
		const u = ip.unevaluableCount;
		lines.push(
			`Server impact preview: ${ip.path}, generation ${ip.active.generation} (${ip.active.digest.slice(0, 19)}) to ${ip.candidate.digest.slice(0, 19)}, ${ip.exhaustive ? "every named pair" : "a sample"}`,
			`  ${sum.pairsEvaluated} pairs evaluated: ${sum.grantsGained} grants gained, ${sum.grantsLost} lost (${sum.subjectsGaining} subjects gaining, ${sum.subjectsLosing} losing)`,
		);
		for (const change of ip.changes) {
			lines.push(
				`  ${change.after.allowed ? "+" : "-"} ${formatRef(change.subject)} ${change.label} (${change.permission}) on ${formatRef(change.resource)}: ${change.before.code} → ${change.after.code}`,
			);
		}
		lines.push(
			`  ${u.total} not evaluable (${u.SUBJECT_INELIGIBLE} subject ineligible, ${u.RESOURCE_NOT_FOUND} resource not found)`,
			`  Custom roles losing availability: ${ip.customRolesLosingAvailability.length === 0 ? "none" : ip.customRolesLosingAvailability.join(", ")}`,
		);
	}
	lines.push("");
	const g = report.guardrail;
	if (g.status === "skipped") lines.push(`Guardrail simulation: skipped. ${g.reason}.`);
	else {
		const s = g.simulation;
		lines.push(
			`Guardrail simulation: ${s.policyId} over ${g.decisions}, tenant ${g.tenantId}, ${g.since} to ${g.until}`,
			`  ${s.scanned} records in the window (${g.outsideWindow} outside it), ${s.considered} allowed by Rolebook, ${s.matched} matched`,
			`  block ${s.byEffect.block}, requireApproval ${s.byEffect.requireApproval}, notify ${s.byEffect.notify}, exception ${s.byEffect.exception}; ${s.uncertain} uncertain, ${s.distinctSubjects} subjects, ${s.matchesPerDay} a day`,
		);
		for (const sample of s.samples as readonly {
			readonly recordId: string;
			readonly at: string;
			readonly subject: { readonly type: string; readonly id: string };
			readonly permission: string;
			readonly resource: { readonly type: string; readonly id: string };
			readonly effect: string;
			readonly uncertain: boolean;
		}[]) {
			lines.push(
				`  ${sample.effect} ${sample.recordId} ${sample.at}: ${formatRef(sample.subject)} ${sample.permission} on ${formatRef(sample.resource)}${sample.uncertain ? " (uncertain)" : ""}`,
			);
		}
	}
	lines.push("");
	const sh = report.shadow;
	if (sh.status === "skipped") lines.push(`Shadow comparison: skipped. ${sh.reason}.`);
	else {
		const r = sh.report;
		const c = r.counts;
		lines.push(
			`Shadow comparison: run ${r.runId} against the candidate, digest ${r.policyDigest.slice(0, 12)}`,
			`  ${r.compared} compared: ${c.match_allow} match allow, ${c.match_deny} match deny, ${c.false_allow} false allow, ${c.false_deny} false deny`,
			`  ${c.rolebook_error_legacy_allow + c.rolebook_error_legacy_deny} Rolebook errors, ${c.noncomparable} not comparable`,
			sh.cutover.ready
				? "  Cutover: ready"
				: `  Cutover: not ready (${sh.cutover.blockers.join(", ")})`,
		);
	}
	lines.push("", report.impact ? "Impact found." : "No impact found.");
	return lines;
}

/** Runs `read` on a checked agent path, naming the path as the agent wrote it in any error. */
async function asWritten<T>(
	path: string,
	cwd: string,
	read: (real: string) => Promise<T>,
): Promise<T> {
	const real = await agentJsonPath(path, cwd);
	try {
		return await read(real);
	} catch (error) {
		if (!(error instanceof CliError)) throw error;
		throw new CliError(error.code, error.message.split(real).join(path), error.exitCode);
	}
}

/**
 * Readers for paths an agent supplies: each must pass `agentJsonPath`, so only `.json` data inside
 * the working directory is read and no module ever runs. Only when the agent gave no baseline and
 * the operator's ROLEBOOK_POLICY stands in for it (`defaultedBaseline`) is that file read as the
 * get_policy tool reads it. A path the agent writes is checked even when it names the same file.
 */
export function agentReaders(cwd: string, defaultedBaseline?: string): WhatIfReaders {
	return {
		policy: (path, side) =>
			side === "baseline" && defaultedBaseline !== undefined && path === defaultedBaseline
				? loadPolicy(path, cwd)
				: asWritten(path, cwd, (real) => loadPolicy(real, cwd)),
		json: (path) => asWritten(path, cwd, (real) => readJsonFile(real, cwd)),
	};
}
