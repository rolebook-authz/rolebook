import { describe, expect, test } from "bun:test";
import {
	AccessListingUnavailableError,
	HierarchyUnavailableError,
	SharingHttpError,
} from "@rolebook/client";
import { parseBaseUrl, resolveServerConfig } from "../src/config.js";
import { CliError } from "../src/io.js";
import { remoteFailure } from "../src/remote.js";

function failure(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(CliError);
		return (error as CliError).message;
	}
	throw new Error("expected a failure");
}

describe("server configuration", () => {
	test("needs a URL and an identity: it fails closed", () => {
		expect(failure(() => resolveServerConfig({}))).toContain("No Rolebook server is configured");
		expect(
			failure(() => resolveServerConfig({ ROLEBOOK_URL: "https://app.test/api/sharing" })),
		).toContain("No identity is configured");
		expect(
			failure(() =>
				resolveServerConfig({ ROLEBOOK_URL: "https://app.test/api/sharing", ROLEBOOK_TOKEN: "" }),
			),
		).toContain("No identity");
	});

	test("builds the credential headers from the environment only", () => {
		const config = resolveServerConfig({
			ROLEBOOK_URL: "https://app.test/api/sharing/",
			ROLEBOOK_TOKEN: "abc",
			ROLEBOOK_COOKIE: "session=xyz; theme=dark",
			ROLEBOOK_HEADERS: JSON.stringify({ "X-Rolebook-Team": "team_1" }),
			ROLEBOOK_TIMEOUT_MS: "2500",
		});
		expect(config).toEqual({
			baseUrl: "https://app.test/api/sharing",
			headers: {
				authorization: "Bearer abc",
				cookie: "session=xyz; theme=dark",
				"x-rolebook-team": "team_1",
			},
			timeoutMs: 2500,
		});
		expect(Object.isFrozen(config.headers)).toBe(true);
		expect(
			resolveServerConfig({ ROLEBOOK_COOKIE: "s=1" }, "http://localhost:3000/api").baseUrl,
		).toBe("http://localhost:3000/api");
	});

	test("refuses unsafe URLs", () => {
		const env = { ROLEBOOK_TOKEN: "t" };
		expect(failure(() => resolveServerConfig(env, "not a url"))).toContain("is not a URL");
		expect(failure(() => resolveServerConfig(env, "ftp://app.test"))).toContain("must use https");
		expect(failure(() => resolveServerConfig(env, "http://app.test/api"))).toContain(
			"Plain http is accepted only",
		);
		expect(failure(() => resolveServerConfig(env, "https://u:p@app.test/api"))).toContain(
			"user name or password",
		);
		expect(failure(() => resolveServerConfig(env, "https://app.test/api?x=1"))).toContain(
			"query or a fragment",
		);
		expect(failure(() => resolveServerConfig(env, "https://app.test/api#x"))).toContain(
			"query or a fragment",
		);
		expect(parseBaseUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
		expect(parseBaseUrl("http://[::1]:8080/x")).toBe("http://[::1]:8080/x");
	});

	test("refuses credentials that could smuggle headers", () => {
		const url = { ROLEBOOK_URL: "https://app.test" };
		expect(failure(() => resolveServerConfig({ ...url, ROLEBOOK_TOKEN: "a b" }))).toContain(
			"printable ASCII",
		);
		expect(
			failure(() => resolveServerConfig({ ...url, ROLEBOOK_TOKEN: "a\r\nX-Evil: 1" })),
		).toContain("printable ASCII");
		expect(failure(() => resolveServerConfig({ ...url, ROLEBOOK_COOKIE: "a\nb" }))).toContain(
			"cannot hold",
		);
		expect(failure(() => resolveServerConfig({ ...url, ROLEBOOK_HEADERS: "{" }))).toContain(
			"JSON object",
		);
		expect(failure(() => resolveServerConfig({ ...url, ROLEBOOK_HEADERS: "[]" }))).toContain(
			"JSON object",
		);
		expect(
			failure(() => resolveServerConfig({ ...url, ROLEBOOK_HEADERS: '{"bad name":"x"}' })),
		).toContain("not a header name");
		expect(
			failure(() => resolveServerConfig({ ...url, ROLEBOOK_HEADERS: '{"Host":"x"}' })),
		).toContain("may not set host");
		expect(
			failure(() => resolveServerConfig({ ...url, ROLEBOOK_HEADERS: '{"Origin":"x"}' })),
		).toContain("may not set origin");
		expect(failure(() => resolveServerConfig({ ...url, ROLEBOOK_HEADERS: '{"x-a":1}' }))).toContain(
			"not a header string",
		);
		expect(
			failure(() =>
				resolveServerConfig({
					...url,
					ROLEBOOK_TOKEN: "t",
					ROLEBOOK_HEADERS: '{"Authorization":"x"}',
				}),
			),
		).toContain("sets a header twice");
		expect(
			failure(() => resolveServerConfig({ ...url, ROLEBOOK_TOKEN: "t", ROLEBOOK_TIMEOUT_MS: "0" })),
		).toContain("TIMEOUT_MS");
		expect(
			failure(() =>
				resolveServerConfig({ ...url, ROLEBOOK_TOKEN: "t", ROLEBOOK_TIMEOUT_MS: "999999" }),
			),
		).toContain("TIMEOUT_MS");
	});
});

describe("remote failures", () => {
	test("each client failure becomes a short, safe message", () => {
		expect(remoteFailure(new SharingHttpError(0, "TIMEOUT", "x")).code).toBe("UNREACHABLE");
		expect(remoteFailure(new SharingHttpError(403, "CSRF", "x")).code).toBe("FORBIDDEN");
		expect(remoteFailure(new SharingHttpError(502, "UNEXPECTED_RESPONSE", "x")).message).toContain(
			"did not answer as a Rolebook Sharing API (HTTP 502)",
		);
		expect(remoteFailure(new SharingHttpError(500, "INTERNAL", "Internal error")).message).toBe(
			"The Rolebook server refused the request (HTTP 500, INTERNAL)",
		);
		expect(
			remoteFailure(new AccessListingUnavailableError("SNAPSHOT_UNAVAILABLE" as never, "busy"))
				.message,
		).toContain("ACCESS_LISTING_UNAVAILABLE");
		expect(remoteFailure(new HierarchyUnavailableError("NOT_ACTIVATED" as never, "off")).code).toBe(
			"HIERARCHY_UNAVAILABLE",
		);
		const own = new CliError("X", "y");
		expect(remoteFailure(own)).toBe(own);
		expect(remoteFailure("anything").code).toBe("UNREACHABLE");
	});
});
