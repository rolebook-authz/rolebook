import { afterEach, describe, expect, test } from "bun:test";
import type { CredentialVerifier } from "../src/index.js";
import {
	ALICE,
	ALICE_TOKEN,
	batchEnvelope,
	batchPath,
	BOB,
	BOUND_TOKEN,
	CHECK_ONLY_TOKEN,
	checkPath,
	cleanup,
	envelope,
	GLOBEX_TOKEN,
	item,
	send,
	setup,
	WRONG_ACTOR_TOKEN,
} from "./helpers.js";

afterEach(cleanup);

function verifier(result: () => unknown): CredentialVerifier & { calls: unknown[] } {
	const calls: unknown[] = [];
	return {
		calls,
		verify: (input) => {
			calls.push(input);
			return result() as never;
		},
	};
}

describe("S03 authentication", () => {
	test("an uncredentialed request is 401 with WWW-Authenticate and never reaches the verifier", async () => {
		const harness = setup();
		const { status, body, response } = await send(harness, checkPath(), envelope(), {
			token: null,
		});
		expect(status).toBe(401);
		expect(body["error"]).toBe("unauthenticated");
		expect(response.headers.get("www-authenticate")).toBe("Bearer");
		expect(harness.verifier.calls).toHaveLength(0);
		expect(harness.calls).toHaveLength(0);
	});

	test("a verifier null is 401; the verifier receives the whole header, a signal and the deadline", async () => {
		const harness = setup();
		const { status } = await send(harness, checkPath(), envelope(), { token: "Bearer unknown" });
		expect(status).toBe(401);
		const input = harness.verifier.calls[0] as Record<string, unknown>;
		expect(input["authorization"]).toBe("Bearer unknown");
		expect(input["signal"]).toBeInstanceOf(AbortSignal);
		expect(input["deadlineMonotonicMs"]).toBe(harness.clock.mono + 500);
	});

	test("the scheme is case-insensitive", async () => {
		const harness = setup();
		const lower = await send(harness, checkPath(), envelope(), { token: "bearer alice-token" });
		// The fake verifier's table is exact, so this reaches it and is unknown there.
		expect(lower.status).toBe(401);
		expect((harness.verifier.calls[0] as Record<string, unknown>)["authorization"]).toBe(
			"bearer alice-token",
		);
	});

	test("a throwing verifier is authentication_unavailable, never anonymous", async () => {
		for (const result of [
			() => {
				throw new Error("idp down");
			},
			() => Promise.reject(new Error("idp down")),
		]) {
			const harness = setup({ verifier: verifier(result) });
			const { status, body } = await send(harness, checkPath(), envelope());
			expect(status).toBe(503);
			expect(body["error"]).toBe("authentication_unavailable");
			expect(harness.calls).toHaveLength(0);
		}
	});

	test("a malformed non-null verifier result is authentication_unavailable", async () => {
		const malformed: unknown[] = [
			{ credentialId: "cred-alice" },
			{ credentialId: "cred-alice", actorId: "svc-alice", extra: 1 },
			{ credentialId: "", actorId: "svc-alice" },
			{ credentialId: "cred-alice", actorId: "x".repeat(129) },
			{ credentialId: "cred-alice", actorId: "café" },
			{ credentialId: 1, actorId: "svc-alice" },
			"cred-alice",
			Object.create({ credentialId: "cred-alice", actorId: "svc-alice" }),
			undefined,
		];
		for (const result of malformed) {
			const harness = setup({ verifier: verifier(async () => result) });
			const { status, body } = await send(harness, checkPath(), envelope());
			expect(status).toBe(503);
			expect(body["error"]).toBe("authentication_unavailable");
		}
	});
});

describe("S03 grants and subject authorization", () => {
	test("wrong scope, unknown scope, wrong actor and ungranted operation are the same 403", async () => {
		const harness = setup();
		const bodies: Record<string, unknown>[] = [];
		for (const [path, token] of [
			[checkPath("globex"), ALICE_TOKEN],
			[checkPath("nowhere"), ALICE_TOKEN],
			[checkPath("acme"), GLOBEX_TOKEN],
			[checkPath("acme"), WRONG_ACTOR_TOKEN],
			[batchPath("acme"), CHECK_ONLY_TOKEN],
		] as const) {
			const body = path.endsWith("checkBatch")
				? batchEnvelope([{ id: "a", check: item() }])
				: envelope();
			const result = await send(harness, path, body, { token });
			expect(result.status).toBe(403);
			const rest = { ...result.body };
			delete rest["requestId"];
			bodies.push(rest);
		}
		for (const body of bodies) expect(body).toEqual({ kind: "no_decision", error: "forbidden" });
		expect(harness.calls).toHaveLength(0);
	});

	test("scope authorization does not wait for the body; a malformed body behind it is still 403", async () => {
		const harness = setup();
		const { status } = await send(harness, checkPath("globex"), "{not json", {
			token: ALICE_TOKEN,
		});
		expect(status).toBe(403);
	});

	test("a bound grant may check its own subject only", async () => {
		const harness = setup();
		const own = await send(harness, checkPath(), envelope(), { token: BOUND_TOKEN });
		expect(own.status).toBe(200);
		const other = await send(harness, checkPath(), envelope(item({ subject: { ...BOB } })), {
			token: BOUND_TOKEN,
		});
		expect(other.status).toBe(403);
		expect(other.body["error"]).toBe("forbidden");
		expect(harness.calls).toHaveLength(1);
	});

	test("one forbidden batch item rejects the whole envelope before any provider call", async () => {
		const harness = setup();
		const { status, body } = await send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "a", check: item() },
				{ id: "b", check: item() },
				{ id: "c", check: item({ subject: { ...BOB } }) },
			]),
			{ token: BOUND_TOKEN },
		);
		expect(status).toBe(403);
		expect(Object.keys(body).sort()).toEqual(["error", "kind", "requestId"]);
		expect(harness.calls).toHaveLength(0);
	});

	test("an any-in-scope grant may query another subject; the actor stays the authenticated one", async () => {
		const harness = setup();
		const { status } = await send(harness, checkPath(), envelope(item({ subject: { ...BOB } })));
		expect(status).toBe(200);
		expect(harness.calls[0]?.subject).toEqual(BOB);
		expect(harness.calls[0]?.actorId).toBe("svc-alice");
	});

	test("no provider is invoked before the complete batch preflight passes", async () => {
		const harness = setup();
		const late = [
			item({ action: "fly" }),
			item({ resource: { type: "spaceship", id: "s1" } }),
			item({ subject: { type: "user" } }),
			item({ extra: true }),
		];
		for (const bad of late) {
			const { status } = await send(
				harness,
				batchPath(),
				batchEnvelope([
					{ id: "a", check: item() },
					{ id: "b", check: item() },
					{ id: "c", check: bad },
				]),
			);
			expect(status).toBe(400);
		}
		expect(harness.calls).toHaveLength(0);
	});
});

describe("S03 the provider proves scope membership", () => {
	test("not_found is the indistinguishable 403 subject_or_resource_unavailable", async () => {
		const harness = setup();
		harness.answer = () => ({ kind: "not_found" });
		const { status, body } = await send(harness, checkPath(), envelope());
		expect(status).toBe(403);
		expect(body["error"]).toBe("subject_or_resource_unavailable");
	});

	test("a cross-scope document is authority_invalid", async () => {
		const harness = setup();
		harness.answer = () => ({
			patch: (document) => {
				document["scopeId"] = "globex";
			},
		});
		const { status, body } = await send(harness, checkPath(), envelope());
		expect(status).toBe(503);
		expect(body["error"]).toBe("authority_invalid");
	});

	test("a document about another subject or resource is authority_invalid", async () => {
		const harness = setup();
		for (const patch of [
			(document: Record<string, unknown>) => {
				(document["binding"] as Record<string, unknown>)["subject"] = { ...BOB };
			},
			(document: Record<string, unknown>) => {
				(document["resource"] as Record<string, unknown>)["ref"] = { type: "project", id: "p2" };
			},
		]) {
			harness.answer = () => ({ patch });
			const { status, body } = await send(harness, checkPath(), envelope());
			expect(status).toBe(503);
			expect(body["error"]).toBe("authority_invalid");
		}
		expect(ALICE.id).toBe("alice");
	});
});
