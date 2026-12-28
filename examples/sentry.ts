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

/** Stands in for the original error, whose message can quote a fact or an ID. */
class RolebookFault extends Error {
	override readonly name = "RolebookFault";
	readonly tags: { readonly "rolebook.permission": string; readonly "rolebook.error": string };

	constructor(error: unknown, permission: string) {
		super("Rolebook could not evaluate a check");
		const original = error instanceof Error ? error : undefined;
		this.tags = {
			// A permission name comes from the request until the policy recognizes it.
			"rolebook.permission": PERMISSIONS.has(permission) ? permission : "unknown",
			"rolebook.error": original && ERROR_NAMES.has(original.name) ? original.name : "unknown",
		};
		// Keep the original call sites, without the message that starts the stack.
		const header = original && `${original.name}: ${original.message}\n`;
		if (header && original.stack?.startsWith(header))
			this.stack = `${this.name}: ${this.message}\n${original.stack.slice(header.length)}`;
	}
}

/** Pass this as `onInternalError`. Rolebook calls it for a fault, never for a denial. */
export function reportInternalError(
	error: unknown,
	{ permission }: { readonly permission: string },
): void {
	Sentry.captureException(new RolebookFault(error, permission));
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
	const frames = event.exception?.values?.at(-1)?.stacktrace?.frames ?? [];
	return {
		...pick(event, ["event_id", "timestamp", "platform", "level", "release", "environment"]),
		type: undefined,
		tags: { ...error.tags },
		exception: {
			values: [
				{
					type: error.name,
					value: error.message,
					stacktrace: {
						frames: frames.map((frame) =>
							pick(frame, ["filename", "function", "module", "lineno", "colno", "in_app"]),
						),
					},
				},
			],
		},
	};
}

/** Opt-in: without a DSN, Sentry never starts and `captureException` does nothing. */
export function startSentry(dsn: string | undefined, options: Sentry.NodeOptions = {}): boolean {
	if (!dsn) return false;
	Sentry.init({ ...options, dsn, beforeSend });
	return true;
}

export const authorizer = createAuthorizer(policy, { onInternalError: reportInternalError });
