/**
 * Runs the Sentry recipe with the real SDK and an in-memory transport, then prints every envelope as
 * JSON. The SDK patches process globals, so `tests/v4-sentry-recipe.test.ts` runs this on its own.
 */
import { createAuthorizer, trustedResource } from "@rolebook/core";
import * as Sentry from "@sentry/node";
import { authorizer, policy, reportInternalError, startSentry } from "../../examples/sentry";
import { type CompiledPolicy, compilePolicy } from "../../src/internal/policy";
import { createCompiledAuthorizer } from "../../src/internal/runtime";

const envelopes: unknown[] = [];
const scenario = process.argv[2];
const started = startSentry(scenario === "off" ? undefined : "https://key@sentry.invalid/1", {
	environment: "test",
	// Sentry sends sessions only when it knows the release.
	release: "test",
	// `startSentry` leaves this one out even when the application asks for it.
	integrations: [Sentry.processSessionIntegration()],
	transport: (options) =>
		Sentry.createTransport(options, async ({ body }) => {
			envelopes.push(typeof body === "string" ? body : new TextDecoder().decode(body));
			return { statusCode: 200 };
		}),
});

const subject = { type: "user", id: "secret-subject" };
const resource = trustedResource({ type: "document", id: "secret-resource" }, [], {
	salary: "secret-fact",
});
const assignments = [
	{
		subject,
		role: "reader" as const,
		scope: { resource: resource.ref, appliesTo: "self" as const },
	},
];
const binding = { subject, assignments, context: { note: "secret-fact" } };

/** An authorizer whose rule lookup throws, as a defect inside evaluation would. */
function faulty(error: unknown) {
	const compiled = compilePolicy(policy);
	const roles = {
		has: () => true,
		get: () => {
			throw error;
		},
	};
	return createCompiledAuthorizer(
		{ policy: compiled.policy, roles } as unknown as CompiledPolicy,
		reportInternalError,
	).bind(binding);
}

Sentry.withIsolationScope((scope) => {
	// What an application and Sentry's own integrations commonly put on the scope.
	scope.setUser({
		id: "secret-subject",
		email: "secret-subject@example.com",
		ip_address: "203.0.113.7",
	});
	scope.setTag("tenant", "secret-tenant");
	scope.setExtra("resource", "secret-resource");
	scope.setContext("facts", { salary: "secret-fact" });
	scope.setTransactionName("GET /secret-tenant/secret-resource");
	scope.setFingerprint(["secret-tenant"]);
	scope.addBreadcrumb({ message: "GET /secret-tenant/secret-resource" });
	scope.addAttachment({ filename: "facts.txt", data: "secret-fact" });
	scope.setSDKProcessingMetadata({
		normalizedRequest: { url: "https://app.invalid/secret-tenant?doc=secret-resource" },
	});

	// Local variables and source lines, as Sentry's own integrations add them to a stack frame.
	scope.addEventProcessor((event) => {
		for (const { stacktrace } of event.exception?.values ?? [])
			for (const frame of stacktrace?.frames ?? [])
				Object.assign(frame, { vars: { salary: "secret-fact" }, context_line: "secret-fact" });
		return event;
	});

	const request = { permission: "document:read" as const, resource };
	const codes: string[] = [];
	if (scenario === "denials") {
		const bound = authorizer.bind(binding);
		codes.push(bound.check({ ...request, permission: "document:update" }).code);
		codes.push(createAuthorizer(policy).bind({ subject, assignments: [] }).check(request).code);
		codes.push(bound.check({ ...request, permission: "secret:permission" as never }).code);
		try {
			bound.enforce({ ...request, permission: "document:update" });
		} catch (error) {
			// What Sentry's framework error handlers do with an error that reaches them.
			Sentry.captureException(error);
			codes.push("thrown");
		}
	} else if (scenario === "application-error") {
		Sentry.captureException(new Error("secret-fact"));
	} else if (scenario === "stack") {
		const error = Object.assign(new TypeError("broken"), {
			stack: [
				"TypeError: broken",
				"    at loadTenantSecret (/srv/alice.secret/tenant_acme/doc_99.ts:1:1)",
				"    at eval (eval at run (https://app.invalid/tenant_acme?doc=doc_99:1:1), <anonymous>:1:1)",
			].join("\n"),
		});
		codes.push(faulty(error).check(request).code);
	} else if (scenario === "changing-name") {
		let reads = 0;
		const error = Object.defineProperty(new Error("broken"), "name", {
			get: () => (reads++ === 0 ? "TypeError" : "secret-tenant"),
		});
		reportInternalError(error, request);
	} else if (scenario === "same-call-site") {
		for (const permission of ["document:read", "document:update"])
			reportInternalError(new Error("broken"), { permission });
	} else {
		const error = new TypeError("secret-fact of secret-resource\n    at secret-tenant (a.js:1:1)", {
			cause: new Error("secret-subject"),
		});
		codes.push(faulty(error).check(request).code);
		const named = Object.assign(new Error("secret-fact"), { name: "secret-tenant" });
		codes.push(faulty(named).check(request).code);
		codes.push(faulty("secret-fact").check(request).code);
		reportInternalError(new Error("secret-fact"), { permission: "secret-tenant:read" });
	}
	envelopes.push({ started, codes });
});

await Sentry.flush(2_000);
console.log(JSON.stringify(envelopes));
process.exit(0);
