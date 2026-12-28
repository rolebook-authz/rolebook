/**
 * Sentry recipe. The application reports faults inside Rolebook to its own Sentry project. Rolebook
 * sends nothing by itself, and this file sends nothing without a DSN.
 *
 * `bun test tests/v4-sentry-recipe.test.ts` runs it with the real SDK and reads what would be sent.
 */

import { AuthorizationError, createAuthorizer, definePolicy } from "@rolebook/core";
import * as Sentry from "@sentry/node";

export const policy = definePolicy({
	version: "sentry-recipe",
	resources: {
		document: { actions: ["read", "update"] },
	},
	roles: {
		reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

const PERMISSIONS: ReadonlySet<string> = new Set(
	Object.entries(policy.resources).flatMap(([type, { actions }]) =>
		actions.map((action) => `${type}:${action}`),
	),
);
/** An application error can carry any name, so only standard names are sent. */
const ERROR_NAMES: ReadonlySet<string> = new Set([
	"Error",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"TypeError",
]);

/** Stands in for the original error, whose message, name and stack can all quote a fact or an ID. */
class RolebookFault extends Error {
	override readonly name = "RolebookFault";
	readonly tags: { readonly "rolebook.permission": string; readonly "rolebook.error": string };

	constructor(error: unknown, permission: string) {
		super("Rolebook could not evaluate a check");
		// Read once: an accessor could answer the check with one name and the event with another.
		const errorName: unknown = error instanceof Error ? error.name : undefined;
		this.tags = {
			// A permission name comes from the request until the policy recognizes it.
			"rolebook.permission": PERMISSIONS.has(permission) ? permission : "unknown",
			"rolebook.error":
				typeof errorName === "string" && ERROR_NAMES.has(errorName) ? errorName : "unknown",
		};
	}
}

/** Pass this as `onInternalError`. Rolebook calls it for a fault, never for a denial. */
export function reportInternalError(
	error: unknown,
	{ permission }: { readonly permission: string },
): void {
	const fault = new RolebookFault(error, permission);
	// Sentry drops an event that looks like the previous one, and it does not compare tags.
	Sentry.captureException(fault, { fingerprint: Object.values(fault.tags) });
}

function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
	return Object.fromEntries(
		keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]),
	) as Pick<T, K>;
}

/**
 * Sentry adds the user, request, breadcrumbs and more to every event before it calls `beforeSend`.
 * A Rolebook event is therefore rebuilt from a short list of fields, and everything else is left out.
 */
export function beforeSend(
	event: Sentry.ErrorEvent,
	hint: Sentry.EventHint,
): Sentry.ErrorEvent | null {
	const error = hint.originalException;
	// `enforce()` throws this for an ordinary denial. A denial is an answer, not an error.
	if (error instanceof AuthorizationError) return null;
	// Your application's own errors. Apply your own rules here.
	if (!(error instanceof RolebookFault)) return event;

	hint.attachments = [];
	return {
		...pick(event, ["event_id", "timestamp", "platform", "level", "release", "environment"]),
		type: undefined,
		tags: { ...error.tags },
		// No stack trace: paths, URLs and function names in it can carry an ID.
		exception: { values: [{ type: error.name, value: error.message }] },
	};
}

type SentryOptions = Omit<Sentry.NodeOptions, "dsn" | "beforeSend" | "sendClientReports">;

/** Opt-in: without a DSN, Sentry never starts and `captureException` does nothing. */
export function startSentry(dsn: string | undefined, options: SentryOptions = {}): boolean {
	if (!dsn) return false;
	const { integrations: own = [] } = options;
	Sentry.init({
		...options,
		dsn,
		beforeSend,
		// Client reports count the events that `beforeSend` dropped, so they would count denials.
		sendClientReports: false,
		// A process session carries the `Sentry.setUser` ID and does not pass through `beforeSend`.
		integrations: (defaults) =>
			(typeof own === "function" ? own(defaults) : [...defaults, ...own]).filter(
				({ name }) => name !== "ProcessSession",
			),
	});
	return true;
}

export const authorizer = createAuthorizer(policy, { onInternalError: reportInternalError });
