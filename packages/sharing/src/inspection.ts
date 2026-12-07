/**
 * `TenantSharing.explain`: privileged, bounded, audited current-state inspection of one target
 * decision. The stages run in a fixed order (enabled check; capture and validation; inspection ID;
 * instance slot; host limiter; runtime, inspector and resource; one clock reading; the inspection
 * permission; target; the single evaluation; serialization; audit) and every failure is one fixed
 * code with no detail. Nothing about the target is read before the inspector is authorized, and
 * nothing leaves before the audit sink acknowledges.
 */
import { randomBytes } from "node:crypto";
import {
	createAuthorizer,
	type DecisionCode,
	type ExplainOptions,
	type RolebookPolicy,
} from "@rolebook/core";
import {
	actionPermission,
	bindPrincipal,
	flatDecisionRefused,
	qualifySnapshotPrincipal,
	readState,
	resourceConfiguration,
	type PrincipalBinding,
	type SharingAccess,
} from "./access.js";
import { malformedContext } from "./commands.js";
import { computeEffectivePolicyDigest } from "./effective-policy-digest.js";
import {
	attachInheritedEvidence,
	hierarchyReadEntry,
	hierarchyReadRuntime,
	inheritedEvidence,
} from "./hierarchy-runtime.js";
import {
	captureAccessSnapshot,
	captureInspectionInput,
	captureInspectionPrincipal,
	type InspectionRequest,
} from "./inspection-capture.js";
import {
	inspectionAuditEvent,
	inspectionDecision,
	inspectionEnvelope,
	type InspectionFacts,
	type InspectionOutcome,
} from "./inspection-envelope.js";
import type { InspectionError, InspectionResult } from "./inspection-types.js";
import { sameRef } from "./refs.js";
import type {
	SharingAccessSnapshot,
	SharingResourceConfiguration,
	SharingResourceConfigurations,
	TenantContext,
	TenantPrincipal,
} from "./types.js";

/** Monotonic milliseconds from the validated call entry through the audit acknowledgment. */
export const INSPECTION_DEADLINE_MS = 5_000;
/** Inspections one configured Sharing instance runs at once, across every tenant handle. */
export const MAX_ACTIVE_INSPECTIONS = 32;

const EXPLAIN_OPTIONS: ExplainOptions = Object.freeze({ detail: "conditions" });

/** Every member of Core's `DecisionCode` union. */
const DECISION_CODES: ReadonlySet<string> = new Set<DecisionCode>([
	"ALLOWED",
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
	"EXPLICIT_DENY",
	"NOT_GRANTED",
]);

function failed(code: InspectionError): InspectionResult {
	return Object.freeze({ ok: false, code });
}

const FAILURE = Object.freeze({
	INVALID_REQUEST: failed("INVALID_REQUEST"),
	INSPECTION_DISABLED: failed("INSPECTION_DISABLED"),
	NOT_FOUND_OR_DENIED: failed("NOT_FOUND_OR_DENIED"),
	TARGET_UNAVAILABLE: failed("TARGET_UNAVAILABLE"),
	RATE_LIMITED: failed("RATE_LIMITED"),
	INSPECTION_UNAVAILABLE: failed("INSPECTION_UNAVAILABLE"),
});

const UNAVAILABLE_OUTCOME: InspectionOutcome = Object.freeze({ outcome: "unavailable" });
const TARGET_UNAVAILABLE_OUTCOME: InspectionOutcome = Object.freeze({
	outcome: "target_unavailable",
});

/**
 * Time, randomness, and the evaluator factory inspection uses. Internal: production always uses
 * `DEFAULT_INSPECTION_SEAM`; tests replace parts through `setInspectionSeamForTesting`.
 */
export interface InspectionSeam {
	readonly monotonicNow: () => number;
	/** Run `callback` once after `milliseconds`; the returned function cancels it. */
	readonly schedule: (milliseconds: number, callback: () => void) => () => void;
	readonly randomBytes: (size: number) => Uint8Array;
	readonly createAuthorizer: typeof createAuthorizer;
}

const DEFAULT_INSPECTION_SEAM: InspectionSeam = Object.freeze({
	monotonicNow: () => performance.now(),
	schedule: (milliseconds: number, callback: () => void) => {
		const timer = setTimeout(callback, milliseconds);
		return () => clearTimeout(timer);
	},
	randomBytes: (size: number) => randomBytes(size),
	createAuthorizer,
});

const testSeams = new WeakMap<object, InspectionSeam>();

/**
 * Test-only: the instance created from exactly this options object uses `seam` in place of the
 * defaults. Not exported from the package root, so applications cannot reach it.
 */
export function setInspectionSeamForTesting(options: object, seam: Partial<InspectionSeam>): void {
	testSeams.set(options, Object.freeze({ ...DEFAULT_INSPECTION_SEAM, ...seam }));
}

/** One captured, validated host hook and the object it is called on. */
interface Hook {
	readonly receiver: object;
	readonly call: (...args: unknown[]) => unknown;
}

/** The inspection configuration of one Sharing instance, captured once at construction. */
export interface InspectionState {
	readonly audit: Hook;
	readonly limiter: Hook;
	/** Shared by every `forTenant` handle and every runtime of the instance, across refreshes. */
	readonly slots: { active: number };
	readonly seam: InspectionSeam;
}

function captureHook(holder: unknown, name: string, label: string): Hook {
	const receiver =
		holder !== null && (typeof holder === "object" || typeof holder === "function")
			? holder
			: undefined;
	const call = receiver === undefined ? undefined : (receiver as Record<string, unknown>)[name];
	if (receiver === undefined || typeof call !== "function") {
		throw new TypeError(`inspection.${label}.${name} must be a function`);
	}
	return Object.freeze({ receiver, call: call as Hook["call"] });
}

/**
 * Capture `options.inspection` once. `undefined` disables inspection; any other value must carry
 * a callable `audit.append` and `limiter.acquire`, or construction throws.
 */
export function captureInspectionOptions(options: object): InspectionState | undefined {
	const inspection = (options as { readonly inspection?: unknown }).inspection;
	if (inspection === undefined) return undefined;
	if (inspection === null || typeof inspection !== "object") {
		throw new TypeError("inspection must be an object with audit and limiter hooks");
	}
	const { audit, limiter } = inspection as { readonly audit?: unknown; readonly limiter?: unknown };
	return Object.freeze({
		audit: captureHook(audit, "append", "audit"),
		limiter: captureHook(limiter, "acquire", "limiter"),
		slots: { active: 0 },
		seam: testSeams.get(options) ?? DEFAULT_INSPECTION_SEAM,
	});
}

/** What a tenant handle supplies to `explain`. */
export interface InspectionHost {
	readonly inspection: InspectionState | undefined;
	/** The static resource catalog requests are validated against. */
	readonly catalog: SharingResourceConfigurations;
	/** Pin the one runtime this call evaluates under. Called only after the limiter admits. */
	readonly pin: (tenantId: string) => SharingAccess | Promise<SharingAccess>;
}

/** 128 random bits as 32 lowercase hex characters, or `undefined` when the source fails. */
function inspectionId(seam: InspectionSeam): string | undefined {
	try {
		const bytes = seam.randomBytes(16);
		if (!(bytes instanceof Uint8Array) || bytes.length !== 16) return undefined;
		return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	} catch {
		return undefined;
	}
}

/** The admission a limiter result grants, or `undefined` when it is not exactly a valid shape. */
function captureAdmission(
	value: unknown,
): { readonly allowed: false } | { readonly allowed: true; readonly release: Hook } | undefined {
	try {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return undefined;
		const keys = Reflect.ownKeys(value);
		const read = (key: string) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			return descriptor && "value" in descriptor && descriptor.enumerable === true
				? { value: descriptor.value as unknown }
				: undefined;
		};
		const allowed = read("allowed");
		if (keys.length === 1 && allowed?.value === false) return Object.freeze({ allowed: false });
		const release = read("release");
		if (keys.length !== 2 || allowed?.value !== true || typeof release?.value !== "function")
			return undefined;
		return Object.freeze({
			allowed: true,
			release: Object.freeze({ receiver: value, call: release.value as Hook["call"] }),
		});
	} catch {
		return undefined;
	}
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		typeof (value as { readonly then?: unknown }).then === "function"
	);
}

/**
 * Bind on the frozen state. `unbound` is the projection's own refusal (`bindPrincipal` returns
 * nothing): one of the principal's stored memberships cannot be bound, for example because it
 * names a custom role that was retired. `fault` is a throw, which only an evaluator fault causes.
 * The two stay distinct because the inspector gate answers them differently.
 */
function bindFrozen(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
):
	| { readonly status: "bound"; readonly binding: PrincipalBinding }
	| { readonly status: "unbound" }
	| { readonly status: "fault" } {
	let binding: PrincipalBinding | undefined;
	try {
		binding = bindPrincipal(access, configuration, state, principal);
	} catch {
		return { status: "fault" };
	}
	return binding ? { status: "bound", binding } : { status: "unbound" };
}

/** The terminal lease state of one call: released exactly once, after its work settles. */
interface CallState {
	release: Hook | undefined;
}

/**
 * Call the lease's `release` once, observe its result, and give the instance slot back only once
 * that settles. A throw or rejection is contained: cleanup never retracts or creates a result.
 */
function settle(state: InspectionState, call: CallState): void {
	const release = call.release;
	call.release = undefined;
	const free = () => {
		state.slots.active -= 1;
	};
	if (release === undefined) {
		free();
		return;
	}
	let pending: Promise<unknown>;
	try {
		pending = Promise.resolve(release.call.call(release.receiver));
	} catch {
		pending = Promise.resolve();
	}
	pending.then(free, free);
}

interface Stage {
	readonly state: InspectionState;
	readonly host: InspectionHost;
	readonly context: TenantContext;
	readonly request: InspectionRequest;
	readonly inspectionId: string;
	readonly call: CallState;
	readonly signal: AbortSignal;
	readonly expired: () => boolean;
}

/**
 * Inspect the target after the inspector is authorized. Returns the outcome the audit event
 * records; a deadline that passes here is caught by the caller before any append.
 */
async function inspectTarget(
	stage: Stage,
	evaluation: SharingAccess,
	configuration: SharingResourceConfiguration,
	permission: string,
	resource: SharingAccessSnapshot,
	inspector: TenantPrincipal,
	facts: InspectionFacts,
	faulted: () => boolean,
): Promise<InspectionOutcome> {
	const { context, request } = stage;
	let target = inspector;
	if (!sameRef(request.target, context.actor)) {
		if (stage.expired()) return UNAVAILABLE_OUTCOME;
		let resolved: unknown;
		try {
			resolved = await evaluation.callbacks.identity.resolvePrincipal(
				Object.freeze({ tenantId: context.tenantId, subject: request.target }),
			);
		} catch {
			return UNAVAILABLE_OUTCOME;
		}
		if (stage.expired()) return UNAVAILABLE_OUTCOME;
		const captured = captureInspectionPrincipal(context, request.target, resolved);
		if (captured.status === "ineligible") return TARGET_UNAVAILABLE_OUTCOME;
		if (captured.status === "malformed") return UNAVAILABLE_OUTCOME;
		target = captured.principal;
	}
	return explainTarget(
		evaluation,
		configuration,
		resource,
		target,
		permission,
		request,
		facts,
		faulted,
	);
}

function explainTarget(
	evaluation: SharingAccess,
	configuration: SharingResourceConfiguration,
	resource: SharingAccessSnapshot,
	target: TenantPrincipal,
	permission: string,
	request: InspectionRequest,
	facts: InspectionFacts,
	faulted: () => boolean,
): InspectionOutcome {
	// After authorization a target that cannot be bound is a fault to report, never a denial.
	const bound = bindFrozen(evaluation, configuration, resource, target);
	if (bound.status !== "bound") return UNAVAILABLE_OUTCOME;
	const explanation = bound.binding.bound.explain(
		{
			permission,
			resource: resource.resource,
			...(request.field === undefined ? {} : { field: request.field }),
		},
		EXPLAIN_OPTIONS,
	);
	// A Core fault discards the trace and answers INVALID_REQUEST; never report even that.
	if (faulted()) return UNAVAILABLE_OUTCOME;
	const decision = inspectionDecision(explanation);
	if (!decision) return UNAVAILABLE_OUTCOME;
	const envelope = inspectionEnvelope(facts, decision);
	return envelope ? Object.freeze({ outcome: "explained", envelope }) : UNAVAILABLE_OUTCOME;
}

/** Append the audit event once while time remains, then answer only on acknowledgment. */
async function audited(
	stage: Stage,
	facts: InspectionFacts,
	outcome: InspectionOutcome,
): Promise<InspectionResult> {
	if (stage.expired()) return FAILURE.INSPECTION_UNAVAILABLE;
	try {
		const appended = stage.state.audit.call.call(
			stage.state.audit.receiver,
			inspectionAuditEvent(facts, outcome),
			Object.freeze({ signal: stage.signal }),
		);
		if (!isThenable(appended)) return FAILURE.INSPECTION_UNAVAILABLE;
		await appended;
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}
	if (stage.expired()) return FAILURE.INSPECTION_UNAVAILABLE;
	if (outcome.outcome === "explained") {
		return Object.freeze({ ok: true, code: "EXPLAINED", explanation: outcome.envelope });
	}
	return outcome.outcome === "target_unavailable"
		? FAILURE.TARGET_UNAVAILABLE
		: FAILURE.INSPECTION_UNAVAILABLE;
}

/**
 * Every stage after the instance slot is held. A throw that escapes a stage's own containment is
 * mapped to `INSPECTION_UNAVAILABLE` by the caller.
 */
async function runStages(stage: Stage): Promise<InspectionResult> {
	const { state, host, context, request, expired } = stage;
	// Host limiter: tenant and actor rate limits before any resource or target load.
	if (expired()) return FAILURE.INSPECTION_UNAVAILABLE;
	let acquired: unknown;
	try {
		acquired = await state.limiter.call.call(
			state.limiter.receiver,
			Object.freeze({
				tenantId: context.tenantId,
				actor: context.actor,
				inspectionId: stage.inspectionId,
				signal: stage.signal,
			}),
		);
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}
	const admission = captureAdmission(acquired);
	if (admission?.allowed === true) stage.call.release = admission.release;
	if (expired() || !admission) return FAILURE.INSPECTION_UNAVAILABLE;
	if (!admission.allowed) return FAILURE.RATE_LIMITED;

	// Runtime, inspector, and resource: one pinned runtime, one complete frozen resource state.
	let access: SharingAccess;
	try {
		access = await host.pin(context.tenantId);
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}
	if (expired()) return FAILURE.INSPECTION_UNAVAILABLE;
	const configuration = resourceConfiguration(access.resources, request.resource.type);
	const permission = actionPermission(configuration, request.action);
	if (!configuration || permission === undefined) return FAILURE.INSPECTION_UNAVAILABLE;
	const policyDigest = effectiveDigest(access.policy);
	if (policyDigest === undefined) return FAILURE.INSPECTION_UNAVAILABLE;
	let evaluationFault = false;
	const reportFault = () => {
		evaluationFault = true;
	};
	const inspectionAuthorizer = () =>
		state.seam.createAuthorizer(access.policy, { onInternalError: reportFault });
	let enrolledEvaluation: SharingAccess | undefined;
	const entered = await hierarchyReadEntry(configuration.adapter)?.read({
		tenantId: context.tenantId,
		actor: context.actor,
		resourceId: request.resource.id,
		hierarchy: hierarchyReadRuntime(access),
		inspection: {
			target: request.target,
			authorized(state) {
				evaluationFault = false;
				enrolledEvaluation = undefined;
				if (expired()) return false;
				const evidence = inheritedEvidence(state);
				if (!evidence) throw new Error("Missing enrolled inspection evidence");
				const evaluatedAt = Date.parse(evidence.readPoint.evaluatedAt);
				const snapshot = captureAccessSnapshot(state, context, request.resource);
				if (!Number.isSafeInteger(evaluatedAt) || evaluatedAt < 0 || !snapshot) {
					evaluationFault = true;
					return false;
				}
				enrolledEvaluation = Object.freeze({
					...access,
					authorizer: inspectionAuthorizer(),
					clock: frozenClock(evaluatedAt),
				});
				const gate = bindPrincipal(
					enrolledEvaluation,
					configuration,
					attachInheritedEvidence(snapshot, evidence),
					evidence.principal,
				)?.bound.check({
					permission: configuration.management.inspect ?? configuration.management.members,
					resource: snapshot.resource,
				});
				if (gate && (!DECISION_CODES.has(gate.code) || gate.allowed !== (gate.code === "ALLOWED")))
					evaluationFault = true;
				return !evaluationFault && gate?.allowed === true;
			},
		},
	});
	if (entered?.kind === "inherited") {
		if (expired() || evaluationFault) return FAILURE.INSPECTION_UNAVAILABLE;
		if (!entered.state || !Object.hasOwn(entered, "targetState"))
			return FAILURE.NOT_FOUND_OR_DENIED;
		const evidence = inheritedEvidence(entered.state);
		if (!evidence || !enrolledEvaluation) return FAILURE.INSPECTION_UNAVAILABLE;
		const facts: InspectionFacts = {
			inspectionId: stage.inspectionId,
			tenantId: context.tenantId,
			actor: context.actor,
			request,
			evaluatedAt: Date.parse(evidence.readPoint.evaluatedAt),
			sharingRevision: entered.state.sharingRevision,
			policyVersion: access.policyVersion,
			policyDigest,
		};
		let outcome: InspectionOutcome = TARGET_UNAVAILABLE_OUTCOME;
		try {
			if (entered.targetState) {
				const target = inheritedEvidence(entered.targetState);
				const snapshot = captureAccessSnapshot(entered.targetState, context, request.resource);
				outcome =
					target && snapshot
						? explainTarget(
								enrolledEvaluation,
								configuration,
								attachInheritedEvidence(snapshot, target),
								target.principal,
								permission,
								request,
								facts,
								() => evaluationFault,
							)
						: UNAVAILABLE_OUTCOME;
			}
		} catch {
			outcome = UNAVAILABLE_OUTCOME;
		}
		return audited(stage, facts, outcome);
	}
	if (flatDecisionRefused(access, request.resource.type)) return FAILURE.INSPECTION_UNAVAILABLE;
	let resolved: unknown;
	try {
		resolved = await access.callbacks.identity.resolvePrincipal(
			Object.freeze({ tenantId: context.tenantId, subject: context.actor }),
		);
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}
	if (expired()) return FAILURE.INSPECTION_UNAVAILABLE;
	const inspector = captureInspectionPrincipal(context, context.actor, resolved);
	if (inspector.status === "ineligible") return FAILURE.NOT_FOUND_OR_DENIED;
	if (inspector.status === "malformed") return FAILURE.INSPECTION_UNAVAILABLE;
	let loaded: SharingAccessSnapshot | undefined;
	try {
		loaded = await readState(
			context,
			request.resource,
			configuration,
			inspector.principal,
			undefined,
			{
				projection: false,
			},
		);
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}
	if (expired()) return FAILURE.INSPECTION_UNAVAILABLE;
	if (!loaded) return FAILURE.NOT_FOUND_OR_DENIED;
	let inspectorPrincipal = inspector.principal;
	try {
		inspectorPrincipal = qualifySnapshotPrincipal(inspector.principal, loaded);
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}
	const resource = captureAccessSnapshot(loaded, context, request.resource);
	if (!resource) return FAILURE.INSPECTION_UNAVAILABLE;

	// One clock reading, after resource and principal capture and before any projection.
	let evaluatedAt: number;
	try {
		evaluatedAt = Date.prototype.getTime.call(access.clock.now());
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}
	if (!Number.isSafeInteger(evaluatedAt) || evaluatedAt < 0) return FAILURE.INSPECTION_UNAVAILABLE;
	const faulted = () => evaluationFault;
	let evaluation: SharingAccess;
	try {
		const authorizer = inspectionAuthorizer();
		// The captured-time seam: membership expiry for both bindings is decided at `evaluatedAt`.
		evaluation = Object.freeze({ ...access, authorizer, clock: frozenClock(evaluatedAt) });
	} catch {
		return FAILURE.INSPECTION_UNAVAILABLE;
	}

	// The single configured inspection permission, checked once, resource-wide.
	const inspectPermission = configuration.management.inspect ?? configuration.management.members;
	const bound = bindFrozen(evaluation, configuration, resource, inspectorPrincipal);
	// An inspector whose own stored membership cannot be bound (a retired custom role, say) is not
	// authorized, and must get the answer a missing resource gets, as in `describeAccess`. Only a
	// throw is a fault.
	if (bound.status === "unbound") return FAILURE.NOT_FOUND_OR_DENIED;
	if (bound.status === "fault") return FAILURE.INSPECTION_UNAVAILABLE;
	const gate = bound.binding.bound.check({
		permission: inspectPermission,
		resource: resource.resource,
	});
	if (faulted()) return FAILURE.INSPECTION_UNAVAILABLE;
	// Every valid non-allow is the private denial, as in `describeAccess`: an inspector whose own
	// assignments are faulty must not learn from a different answer whether the resource exists.
	// Only a value outside Core's contract is a fault.
	if (!DECISION_CODES.has(gate.code)) return FAILURE.INSPECTION_UNAVAILABLE;
	if (gate.code !== "ALLOWED") {
		return gate.allowed === false ? FAILURE.NOT_FOUND_OR_DENIED : FAILURE.INSPECTION_UNAVAILABLE;
	}
	if (gate.allowed !== true) return FAILURE.INSPECTION_UNAVAILABLE;

	// Authorized: from here every terminal outcome is audited while time remains.
	const facts: InspectionFacts = Object.freeze({
		inspectionId: stage.inspectionId,
		tenantId: context.tenantId,
		actor: context.actor,
		request,
		evaluatedAt,
		sharingRevision: resource.sharingRevision,
		policyVersion: access.policyVersion,
		policyDigest,
	});
	let outcome: InspectionOutcome;
	try {
		outcome = await inspectTarget(
			stage,
			evaluation,
			configuration,
			permission,
			resource,
			inspectorPrincipal,
			facts,
			faulted,
		);
	} catch {
		outcome = UNAVAILABLE_OUTCOME;
	}
	return audited(stage, facts, outcome);
}

/** Digests of compiled runtime policies, which are frozen, so one computation serves each. */
const digests = new WeakMap<RolebookPolicy, string>();

function effectiveDigest(policy: RolebookPolicy): string | undefined {
	let digest = digests.get(policy);
	if (digest === undefined) {
		try {
			digest = computeEffectivePolicyDigest(policy);
		} catch {
			return undefined;
		}
		digests.set(policy, digest);
	}
	return digest;
}

function frozenClock(evaluatedAt: number): SharingAccess["clock"] {
	return Object.freeze({ now: () => new Date(evaluatedAt) });
}
/**
 * Run one inspection for a captured tenant context. Disabled answers before the input is touched.
 * The deadline starts right after that check; once it passes the caller gets
 * `INSPECTION_UNAVAILABLE`, no further stage starts, and the slot stays held until the pending
 * stage and the lease release settle.
 */
export async function explainInspection(
	host: InspectionHost,
	context: TenantContext,
	input: unknown,
): Promise<InspectionResult> {
	const state = host.inspection;
	if (!state) return FAILURE.INSPECTION_DISABLED;
	const { seam } = state;
	const started = seam.monotonicNow();
	const elapsed = () => seam.monotonicNow() - started;
	// Latched by the deadline timer, so no stage starts after the caller has been answered, even
	// when the timer fires before the monotonic reading crosses the deadline.
	let timedOut = false;
	const expired = () => timedOut || !(elapsed() < INSPECTION_DEADLINE_MS);
	const request = captureInspectionInput(input, host.catalog, context.actor);
	if (!request) return FAILURE.INVALID_REQUEST;
	// A handle bound to a malformed tenant or actor has no inspector that could ever be eligible.
	if (malformedContext(context)) return FAILURE.NOT_FOUND_OR_DENIED;
	if (expired()) return FAILURE.INSPECTION_UNAVAILABLE;
	const id = inspectionId(seam);
	if (id === undefined) return FAILURE.INSPECTION_UNAVAILABLE;
	if (state.slots.active >= MAX_ACTIVE_INSPECTIONS) return FAILURE.RATE_LIMITED;
	state.slots.active += 1;
	const controller = new AbortController();
	const call: CallState = { release: undefined };
	const work = runStages(
		Object.freeze({
			state,
			host,
			context,
			request,
			inspectionId: id,
			call,
			signal: controller.signal,
			expired,
		}),
	).catch(() => FAILURE.INSPECTION_UNAVAILABLE);
	// Attached first, so the slot and the lease are cleaned up whatever happens to the timer.
	void work.then(() => settle(state, call));
	let cancel: (() => void) | undefined;
	const deadline = new Promise<InspectionResult>((resolve) => {
		const expire = () => {
			timedOut = true;
			controller.abort();
			resolve(FAILURE.INSPECTION_UNAVAILABLE);
		};
		try {
			cancel = seam.schedule(Math.max(0, INSPECTION_DEADLINE_MS - elapsed()), expire);
		} catch {
			// Without a deadline timer the call cannot be bounded: answer now and start no stage.
			expire();
		}
	});
	const result = await Promise.race([work, deadline]);
	cancel?.();
	return result;
}
