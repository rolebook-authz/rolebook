/** Server-only membership provisioning on a registered bound Better Auth instance. */
import { isProxy } from "node:util/types";
import { RolebookConfigurationError } from "./errors.js";
import { isKit } from "./factory.js";
import { pluginOf, type RolebookAuthLike } from "./helpers.js";
import type { FirstAdmission } from "./tenancy-contract.js";
import { boundOperator } from "./tenancy-kit.js";
import type {
	RolebookMembershipLifecycle,
	RolebookHoldInput,
	RolebookLifecycleInput,
} from "./tenancy-lifecycle-types.js";
import { boundInitialized, pinPeerForRequest } from "./tenancy-server.js";
import { isScopeTenant } from "./tenancy-wire.js";

export interface RolebookActivationInput {
	readonly operationId: string;
}
export type RolebookActivationResult =
	| Readonly<{ status: "activated" | "already_activated"; activation: string }>
	| Readonly<{ status: "refused"; reason: string }>;

/** The subject to provision: a user of the deployment and the tenant to admit them into. */
export interface RolebookFirstAdmissionInput {
	readonly tenantId: string;
	readonly subjectId: string;
}

/**
 * The first admission's answer. `admitted` the first time, `already_admitted` for a subject this
 * deployment already admitted; a refusal changes no binding.
 */
export type RolebookFirstAdmissionResult =
	| Readonly<{ status: "admitted" | "already_admitted" }>
	| Readonly<{
			status: "refused";
			reason: Extract<FirstAdmission, { status: "refused" }>["reason"];
	  }>;

/** Server-side identity evidence only. Authorization must be verified separately. */
export interface RolebookPeerPin {
	readonly actor: string;
	readonly tenantId: string;
	readonly actorGeneration: bigint;
	readonly deploymentId: string;
	readonly restoreEpoch: string;
}

/** The operator helper of one Better Auth instance's `single` or `membership-table` kit. */
export interface RolebookMembership extends RolebookMembershipLifecycle {
	/** Authenticate the current peer before submitting an operator job. */
	pinPeer(headers: Headers, input: { readonly tenantId: string }): Promise<RolebookPeerPin>;
	/** Run offline and persist the returned activation in trusted server configuration. */
	activate(input: RolebookActivationInput): Promise<RolebookActivationResult>;
	/** Admit one subject that has no binding yet, from the application's live source rows. */
	admitFirst(input: RolebookFirstAdmissionInput): Promise<RolebookFirstAdmissionResult>;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** An opaque ID: a nonempty, well-formed string of at most 128 code units, no NUL, no BOM. */
function opaqueId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 128 &&
		!LONE_SURROGATE.test(value) &&
		!value.includes("\u0000") &&
		!value.startsWith("﻿")
	);
}

/**
 * The operator helper of the `single` or `membership-table` kit registered on `auth` through
 * `rolebook(kit)`. Server only: never expose it through a route a client can call without your
 * own operator authorization.
 */
export function getRolebookMembership<TAuth extends RolebookAuthLike>(
	auth: TAuth,
): RolebookMembership {
	const { kit, binding } = pluginOf(auth);
	if (isKit(kit) || !binding)
		throw new RolebookConfigurationError(
			"INVALID_OPTIONS",
			"getRolebookMembership(auth) needs a single or membership-table kit; an organization kit uses removeMemberAccess()",
		);
	const context = (auth as { readonly $context?: unknown }).$context;
	/** This instance's own bound initialization, before any operator work. */
	const initialized = async (): Promise<void> => {
		if (
			(typeof context !== "object" && typeof context !== "function") ||
			context === null ||
			typeof (context as PromiseLike<unknown>).then !== "function"
		)
			throw new TypeError(
				"auth.$context is missing: pass the Better Auth instance rolebook(kit) is registered on",
			);
		await context;
		if (binding === undefined || !boundInitialized(binding))
			throw new TypeError(
				"rolebook(kit) has not initialized on this Better Auth instance; no operator work runs",
			);
	};
	return Object.freeze({
		pinPeer(headers: Headers, input: { readonly tenantId: string }) {
			return pinPeerForRequest(auth, binding, headers, input, initialized);
		},
		async activate(input: RolebookActivationInput) {
			const { operationId } = captureRequest(input, ["operationId"]);
			await initialized();
			return boundOperator(kit).activate(operationId);
		},
		async suspend(input: RolebookHoldInput) {
			const request = captureRequest(input, holdKeys);
			await initialized();
			return boundOperator(kit).lifecycle().suspend(request);
		},
		async clearHold(input: RolebookHoldInput) {
			const request = captureRequest(input, holdKeys);
			await initialized();
			return boundOperator(kit).lifecycle().clearHold(request);
		},
		async resume(input: RolebookLifecycleInput) {
			const request = captureRequest(input, baseKeys);
			await initialized();
			return boundOperator(kit).lifecycle().resume(request);
		},
		async retire(input: RolebookLifecycleInput) {
			const request = captureRequest(input, baseKeys);
			await initialized();
			return boundOperator(kit).lifecycle().retire(request);
		},
		async readmit(input: RolebookLifecycleInput) {
			const request = captureRequest(input, baseKeys);
			await initialized();
			return boundOperator(kit).lifecycle().readmit(request);
		},
		async admitFirst(input: RolebookFirstAdmissionInput): Promise<RolebookFirstAdmissionResult> {
			const request = captureRequest(input, ["tenantId", "subjectId"]);
			await initialized();
			const answer = await boundOperator(kit).admitFirst(request);
			// The binding generation stays private: only the status (and a refusal's reason) is public.
			if (answer.status === "refused")
				return Object.freeze({ status: "refused" as const, reason: answer.reason });
			return Object.freeze({ status: answer.status });
		},
	});
}

const baseKeys = ["tenantId", "subjectId", "operationId"] as const;
const holdKeys = [...baseKeys, "holdId", "reason"] as const;

function captureRequest<T extends object>(input: T, keys: readonly (keyof T & string)[]): T {
	const fail = () => new TypeError(`Expected exactly ${keys.join(", ")}`);
	if (
		typeof input !== "object" ||
		input === null ||
		isProxy(input) ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) ||
		Reflect.ownKeys(input).length !== keys.length
	)
		throw fail();
	const copy: Record<string, string> = Object.create(null);
	for (const key of keys) {
		const d = Object.getOwnPropertyDescriptor(input, key);
		if (
			!d?.enumerable ||
			!("value" in d) ||
			!opaqueId(d.value) ||
			(key === "tenantId" && !isScopeTenant(d.value))
		)
			throw fail();
		copy[key] = d.value;
	}
	return Object.freeze(copy) as T;
}
