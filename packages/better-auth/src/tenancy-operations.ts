/**
 * `getRolebookMembership(auth)`: the server-only operator helper of a `single` or
 * `membership-table` kit. It takes the kit from the `rolebook()` plugin registered on `auth`, so an
 * application never constructs a verifier, a lease or an authority object, and it reaches the
 * kit's private operator only through the tenancy registry (`boundOperator`).
 *
 * - `enroll()`: the explicit, offline enrollment of the deployment. It runs after Better Auth's own
 *   migrations, the application's tables and `getRolebookMigrations(auth).apply()`, never on its
 *   own: no request, sign-in, readiness probe or `apply()` enrolls. It waits for this Better Auth
 *   instance's initialization (the bound `init` checks) before it reads or writes anything.
 * - `admitFirst({ tenantId, subjectId })`: the trusted provisioning of one subject that had no
 *   binding when the deployment was armed (a user who signed up later, or a new membership).
 *
 * Organization kits have neither (`INVALID_OPTIONS`, synchronously); they keep
 * `removeMemberAccess` and the member-removal hook.
 */
import { RolebookConfigurationError } from "./errors.js";
import { isKit } from "./factory.js";
import { pluginOf, type RolebookAuthLike } from "./helpers.js";
import type { BoundEnrollment, FirstAdmission } from "./tenancy-contract.js";
import { boundOperator } from "./tenancy-kit.js";
import { boundInitialized } from "./tenancy-server.js";
import { isScopeTenant } from "./tenancy-wire.js";

/** Why an enrollment was refused. Nothing was written. */
export type RolebookEnrollmentRefusal = Extract<BoundEnrollment, { enrolled: false }>["reason"];

/**
 * The enrollment's answer: `created` the first time, `already_enrolled` for an exact verified
 * replay, or a refusal with its reason.
 */
export type RolebookEnrollmentResult = BoundEnrollment;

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

/** The operator helper of one Better Auth instance's `single` or `membership-table` kit. */
export interface RolebookMembership {
	/** Enroll the deployment, offline and explicitly. Safe to rerun: `already_enrolled`. */
	enroll(): Promise<RolebookEnrollmentResult>;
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

/** `{ tenantId, subjectId }`, captured eagerly as own data: a malformed input is a `TypeError`. */
function captureFirstAdmission(input: unknown): RolebookFirstAdmissionInput {
	const shape = "admitFirst takes exactly { tenantId: string, subjectId: string }";
	if (typeof input !== "object" || input === null || Array.isArray(input))
		throw new TypeError(shape);
	const prototype = Object.getPrototypeOf(input);
	if (prototype !== Object.prototype && prototype !== null) throw new TypeError(shape);
	const keys = Reflect.ownKeys(input);
	if (keys.length !== 2 || !keys.includes("tenantId") || !keys.includes("subjectId"))
		throw new TypeError(shape);
	const read = (key: string): unknown => {
		const descriptor = Object.getOwnPropertyDescriptor(input, key) as PropertyDescriptor;
		if (!("value" in descriptor)) throw new TypeError(shape);
		return descriptor.value;
	};
	const tenantId = read("tenantId");
	const subjectId = read("subjectId");
	if (!isScopeTenant(tenantId) || !opaqueId(subjectId)) throw new TypeError(shape);
	return Object.freeze({ tenantId, subjectId });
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
	if (isKit(kit))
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
				"rolebook(kit) has not initialized on this Better Auth instance; no enrollment runs",
			);
	};
	return Object.freeze({
		async enroll(): Promise<RolebookEnrollmentResult> {
			await initialized();
			return boundOperator(kit).enroll();
		},
		admitFirst(input: RolebookFirstAdmissionInput): Promise<RolebookFirstAdmissionResult> {
			let request: RolebookFirstAdmissionInput;
			try {
				request = captureFirstAdmission(input);
			} catch (error) {
				return Promise.reject(error);
			}
			return admit(request);
		},
	});
	async function admit(
		request: RolebookFirstAdmissionInput,
	): Promise<RolebookFirstAdmissionResult> {
		await initialized();
		const answer = await boundOperator(kit).admitFirst(request);
		// The binding generation stays private: only the status (and a refusal's reason) is public.
		if (answer.status === "refused")
			return Object.freeze({ status: "refused" as const, reason: answer.reason });
		return Object.freeze({ status: answer.status });
	}
}
