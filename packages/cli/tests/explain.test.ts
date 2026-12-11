import { describe, expect, test } from "bun:test";
import type { HttpInspectionResult } from "@rolebook/client";
import { explanationLines } from "../src/commands/explain.js";
import { env, run, testServer } from "./harness.js";

describe("explain", () => {
	test("explains an allowed decision for another subject", async () => {
		const server = testServer();
		const result = await run(
			[
				"explain",
				"--resource",
				"project:project_1",
				"--action",
				"read",
				"--subject",
				"user:viewer",
			],
			{
				env: env(),
				fetch: server.fetch,
			},
		);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("ALLOWED  user:viewer → project:project_1 read");
		expect(result.stdout).toContain("Decided by: allow project:read from role project_viewer");
		expect(result.stdout).toContain("Rules considered:");
		expect(server.inspectionEvents).toHaveLength(1);
		expect(server.requests[0]?.body).toEqual({
			resource: { type: "project", id: "project_1" },
			action: "read",
			subject: { type: "user", id: "viewer" },
		});
	});

	test("explains a denial, with a field, as JSON", async () => {
		const server = testServer();
		const result = await run(
			[
				"explain",
				"--resource",
				"project:project_1",
				"--action",
				"manage_members",
				"--subject",
				"user:viewer",
				"--json",
			],
			{ env: env(), fetch: server.fetch },
		);
		expect(result.code).toBe(0);
		const json = JSON.parse(result.stdout);
		expect(json).toMatchObject({
			ok: true,
			code: "EXPLAINED",
			explanation: { decision: { allowed: false } },
		});
		const text = await run(
			[
				"explain",
				"--resource",
				"project:project_1",
				"--action",
				"manage_members",
				"--subject",
				"user:viewer",
			],
			{
				env: env(),
				fetch: server.fetch,
			},
		);
		expect(text.stdout).toContain("DENIED");
		const field = await run(
			["explain", "--resource", "project:project_1", "--action", "read", "--field", "title"],
			{
				env: env(),
				fetch: server.fetch,
			},
		);
		expect(field.stdout + field.stderr).toMatch(/field title|INVALID_REQUEST/);
	});

	test("disabled inspection and an unavailable subject give the same possible causes", async () => {
		const disabled = testServer({ inspection: false });
		const result = await run(["explain", "--resource", "project:project_1", "--action", "read"], {
			env: env(),
			fetch: disabled.fetch,
		});
		expect(result.code).toBe(1);
		expect(result.stdout).toContain(
			"NOT_FOUND_OR_DENIED: Inspection may be disabled, the resource or subject may be unavailable, or you may lack permission to inspect the resource.",
		);
		const missing = await run(
			[
				"explain",
				"--resource",
				"project:project_1",
				"--action",
				"read",
				"--subject",
				"user:missing",
			],
			{ env: env(), fetch: testServer().fetch },
		);
		expect(missing.code).toBe(1);
		expect(missing.stdout).toBe(result.stdout);
	});

	test("an unauthenticated identity is reported, not explained", async () => {
		const server = testServer();
		const result = await run(["explain", "--resource", "project:project_1", "--action", "read"], {
			env: env("wrong"),
			fetch: server.fetch,
		});
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("did not accept the configured credentials (HTTP 401)");
	});

	test("missing flags are usage errors", async () => {
		expect((await run(["explain", "--action", "read"], { env: env() })).code).toBe(2);
		expect((await run(["explain", "--resource", "project:x"], { env: env() })).code).toBe(2);
	});

	test("renders every failure code and the optional parts of an explanation", () => {
		for (const code of ["INVALID_REQUEST", "RATE_LIMITED", "INSPECTION_UNAVAILABLE"] as const) {
			expect(explanationLines({ ok: false, code })[0]).toStartWith(`${code}: `);
		}
		const explained = {
			ok: true,
			code: "EXPLAINED",
			explanation: {
				schema: "rolebook-inspection",
				version: 1,
				inspectionId: "0".repeat(32),
				mode: "current-state",
				evaluatedAt: 0,
				resource: { type: "project", id: "p" },
				target: { type: "user", id: "u" },
				action: "read",
				field: "title",
				sharingRevision: "r1",
				policyVersion: "2.0.0",
				policyDigest: "a".repeat(64),
				redactionVersion: 1,
				capture: { consistency: "captured-inputs" },
				decision: {
					allowed: true,
					code: "ALLOWED",
					permission: "project:read",
					matched: {
						effect: "allow",
						role: "member",
						permission: "project:read",
						via: { type: "team", id: "t" },
					},
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "member",
							permission: "project:read",
							via: { type: "team", id: "t" },
							details: {},
						},
						{
							outcome: "not_matched",
							effect: "deny",
							role: "member",
							permission: "project:read",
							details: {},
						},
					],
					traceTruncated: true,
					conditionTraceTruncated: false,
				},
			},
		} as unknown as HttpInspectionResult;
		const lines = explanationLines(explained).join("\n");
		expect(lines).toContain("(field title)");
		expect(lines).toContain("via team:t");
		expect(lines).toContain("✓ allow project:read (member via team:t)");
		expect(lines).toContain("· deny project:read (member)");
		expect(lines).toContain("more rules were considered");
		expect(lines).toContain("Policy: 2.0.0, digest aaaaaaaaaaaa");
	});
});
