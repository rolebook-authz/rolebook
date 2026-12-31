import { afterEach, describe, expect, test } from "bun:test";
import { createAuthorizer } from "@rolebook/core";
import {
	compileRegistry,
	ConfigurationError,
	RegistryHistory,
	type RegistryState,
} from "../src/registry.js";
import {
	ALICE,
	assignment,
	checkPath,
	cleanup,
	envelope,
	GLOBEX_TOKEN,
	ORG1,
	p1,
	P1_REF,
	POLICY_BYTES,
	POLICY_DOC,
	send,
	setup,
	WS1,
} from "./helpers.js";

afterEach(cleanup);

const provider = { load: async () => ({ kind: "not_found" as const }) };

/** A distinct valid policy per `tag`. */
function policy(tag: number): Uint8Array {
	return p1({ ...POLICY_DOC, version: `v${tag}` });
}

function scope(scopeId: string, policyP1: Uint8Array, overrides: Record<string, unknown> = {}) {
	return {
		scopeId,
		generation: "g1",
		modelId: "model",
		policyGeneration: "p1",
		policyP1,
		authorityProfileId: "profile",
		provider,
		maxFactAgeMs: 1000,
		...overrides,
	};
}

function compiledPolicy(state: RegistryState, scopeId: string) {
	const record = state.deployments.get(scopeId);
	if (record === undefined) throw new Error(`no scope ${scopeId}`);
	return record.policy;
}

function deeplyFrozen(value: unknown): boolean {
	if (value === null || typeof value !== "object") return true;
	return Object.isFrozen(value) && Object.values(value).every(deeplyFrozen);
}

function message(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return (error as Error).message;
	}
	return "accepted";
}

/** Deterministic pseudo-random integers below `bound`. */
function seeded(seed: number): (bound: number) => number {
	let state = seed;
	return (bound) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * bound);
	};
}

describe("S04 compiled policies are reused for identical bytes only", () => {
	test("identical bytes share one frozen policy across scopes and replacements; records stay new", () => {
		const history = new RegistryHistory();
		const registry = () => ({
			grants: [],
			scopes: [scope("a", policy(1)), scope("b", policy(1)), scope("c", policy(2))],
		});
		const first = compileRegistry(registry(), history);
		const second = compileRegistry(registry(), history);
		expect(compiledPolicy(first, "b")).toBe(compiledPolicy(first, "a"));
		expect(compiledPolicy(first, "c")).not.toBe(compiledPolicy(first, "a"));
		expect(deeplyFrozen(compiledPolicy(first, "a"))).toBe(true);
		for (const id of ["a", "b", "c"]) {
			expect(compiledPolicy(second, id)).toBe(compiledPolicy(first, id));
			expect(second.deployments.get(id)).not.toBe(first.deployments.get(id));
		}
		expect(first.deployments.get("a")).not.toBe(first.deployments.get("b"));
	});

	test("nothing survives a registry that no longer uses the policy", () => {
		const history = new RegistryHistory();
		const first = compileRegistry({ grants: [], scopes: [scope("a", policy(1))] }, history);
		compileRegistry({ grants: [], scopes: [scope("b", policy(2))] }, history);
		const third = compileRegistry({ grants: [], scopes: [scope("a", policy(1))] }, history);
		expect(compiledPolicy(third, "a")).not.toBe(compiledPolicy(first, "a"));
		expect(third.deployments.get("a")?.digest).toBe(first.deployments.get("a")?.digest as string);
	});

	test("a rejected replacement keeps none of its policies and drops none of the live ones", () => {
		const history = new RegistryHistory();
		const live = compileRegistry({ grants: [], scopes: [scope("a", policy(1))] }, history);
		let rejected: unknown;
		const failing = {
			grants: [],
			scopes: [scope("b", policy(2)), scope("b", policy(2))],
		};
		expect(
			message(() => {
				rejected = compileRegistry(failing, history);
			}),
		).toContain("repeats");
		expect(rejected).toBeUndefined();
		const raw = new Bun.CryptoHasher("sha256").update(policy(2)).digest("hex");
		expect(history.compiled(raw)).toBeUndefined();
		const next = compileRegistry({ grants: [], scopes: [scope("a", policy(1))] }, history);
		expect(compiledPolicy(next, "a")).toBe(compiledPolicy(live, "a"));
	});

	test("a replacement made by a provider getter during a replacement is not mixed up with it", () => {
		const history = new RegistryHistory();
		let nested: RegistryState | undefined;
		const reentrant = {
			get load() {
				nested ??= compileRegistry({ grants: [], scopes: [scope("n", policy(3))] }, history);
				return provider.load;
			},
		};
		const outer = compileRegistry(
			{
				grants: [],
				scopes: [scope("a", policy(1)), scope("b", policy(2), { provider: reentrant })],
			},
			history,
		);
		expect(nested?.deployments.size).toBe(1);
		// The outer registry was committed last, so its policies are the live ones.
		const again = compileRegistry(
			{ grants: [], scopes: [scope("a", policy(1)), scope("n", policy(3))] },
			history,
		);
		expect(compiledPolicy(again, "a")).toBe(compiledPolicy(outer, "a"));
		expect(compiledPolicy(again, "n")).not.toBe(compiledPolicy(nested as RegistryState, "n"));
	});

	test.each(["generation", "policyGeneration"])(
		"a later getter cannot overwrite a nested %s",
		(key) => {
			const history = new RegistryHistory();
			const nested =
				key === "generation"
					? scope("a", policy(1), { maxFactAgeMs: 2000 })
					: scope("a", policy(3), { generation: "g2" });
			const publish = (...scopes: unknown[]) => compileRegistry({ grants: [], scopes }, history);
			let committed: RegistryState | undefined;
			const reentrant = {
				get load() {
					committed = publish(nested);
					return provider.load;
				},
			};
			const first = scope("a", policy(1));
			expect(() => publish(first, scope("b", policy(2), { provider: reentrant }))).toThrow(
				ConfigurationError,
			);
			expect(() => publish(first)).toThrow(`scopes[0].${key} was already registered`);
			expect(compiledPolicy(publish(nested), "a")).toBe(
				compiledPolicy(committed as RegistryState, "a"),
			);
			// Neither fingerprint of the second scope was published.
			publish(scope("b", policy(4)));
		},
	);

	test("invalid, oversized and mutated bytes are judged on every call", () => {
		const history = new RegistryHistory();
		const bytes = policy(1);
		compileRegistry({ grants: [], scopes: [scope("a", bytes)] }, history);
		const attempt = (value: unknown) =>
			message(() =>
				compileRegistry(
					{ grants: [], scopes: [scope("a", bytes.slice()), scope("b", value as Uint8Array)] },
					history,
				),
			);
		const invalid = p1({ ...POLICY_DOC, roles: {} });
		for (let round = 0; round < 2; round++) {
			expect(attempt("text")).toContain("scopes[1].policyP1 must be a Uint8Array");
			expect(attempt(new Uint8Array(1024 * 1024 + 1))).toContain("scopes[1].policyP1 exceeds");
			expect(attempt(bytes.subarray(1))).toContain("scopes[1].policyP1 is not a P1 document");
			expect(attempt(invalid)).toContain(
				"policyP1 is not a valid Rolebook policy (MALFORMED_ROLE)",
			);
		}
		// The caller's own array changing in place is new content, never a reuse.
		bytes[0] = 0;
		expect(
			message(() => compileRegistry({ grants: [], scopes: [scope("a", bytes)] }, history)),
		).toContain("is not a P1 document");
	});

	test("known bytes do not get past the generation, policy generation or model history", () => {
		const history = new RegistryHistory();
		const scopes = [scope("a", policy(1)), scope("b", policy(2))];
		compileRegistry({ grants: [], scopes }, history);
		// Scope b's bytes are compiled and live, but not under scope a's names.
		const attempt = (overrides: Record<string, unknown>) =>
			message(() =>
				compileRegistry(
					{ grants: [], scopes: [scope("a", policy(2), overrides), scope("b", policy(2))] },
					history,
				),
			);
		expect(attempt({})).toContain("scopes[0].generation was already registered");
		expect(attempt({ generation: "g2" })).toContain("scopes[0].policyGeneration was already");
		expect(attempt({ generation: "g2", policyGeneration: "p2" })).toBe("accepted");
	});

	test("a seeded run of replacements equals compiling every scope from nothing", () => {
		const random = seeded(20260101);
		const history = new RegistryHistory();
		const allow = [{ effect: "allow", permission: "project:read" }];
		const documents = Array.from({ length: 6 }, (_, index) =>
			p1({
				...POLICY_DOC,
				version: `v${index}`,
				roles:
					index % 2 === 0
						? POLICY_DOC.roles
						: { ...POLICY_DOC.roles, workspace_blocked: { scope: "workspace", rules: allow } },
			}),
		);
		const codes = new Set<string>();
		for (let round = 0; round < 60; round++) {
			const scopes = Array.from({ length: 1 + random(5) }, (_, index) => {
				const pick = random(documents.length);
				return scope(`s${index}`, documents[pick] as Uint8Array, {
					generation: `g${pick}`,
					policyGeneration: `p${pick}`,
				});
			});
			const state = compileRegistry({ grants: [], scopes }, history);
			expect(state.deployments.size).toBe(scopes.length);
			for (const entry of scopes) {
				const alone = compileRegistry({ grants: [], scopes: [entry] }, new RegistryHistory());
				const { load: _load, ...actual } = state.deployments.get(entry.scopeId) as never as {
					load: unknown;
				};
				const { load: _other, ...expected } = alone.deployments.get(entry.scopeId) as never as {
					load: unknown;
				};
				expect(actual).toEqual(expected);
				for (const role of ["workspace_editor", "workspace_blocked"]) {
					const decide = (source: RegistryState) =>
						createAuthorizer(compiledPolicy(source, entry.scopeId))
							.bind({
								subject: ALICE,
								assignments: [assignment(ALICE, role, WS1)],
							} as never)
							.check({
								permission: "project:read",
								resource: { ref: P1_REF, ancestors: [WS1, ORG1], attributes: { archived: false } },
							} as never).code;
					const code = decide(state);
					expect(code).toBe(decide(alone));
					codes.add(code);
				}
			}
		}
		expect([...codes].sort()).toEqual(["ALLOWED", "EXPLICIT_DENY"]);
	});
});

describe("S04 a reused policy carries no access", () => {
	test("removing a grant or scope is effective although its policy stays live elsewhere", async () => {
		const harness = setup();
		expect((await send(harness, checkPath(), envelope())).body["code"]).toBe("ALLOWED");
		// Both scopes use the same policy bytes; each keeps its own authority and grants.
		harness.answer = (input) => (input.scopeId === "globex" ? { assignments: [] } : {});
		const other = await send(harness, checkPath("globex"), envelope(), {
			token: GLOBEX_TOKEN,
		});
		expect(other.body["code"]).toBe("NOT_GRANTED");
		expect((await send(harness, checkPath(), envelope())).body["code"]).toBe("ALLOWED");
		const calls = harness.calls.length;
		harness.service.replaceRegistry(harness.registry({ grants: [] }));
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("forbidden");
		harness.service.replaceRegistry({ grants: [], scopes: [harness.scope("globex")] });
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("forbidden");
		expect(harness.calls).toHaveLength(calls);
	});

	test("a changed policy decides the next request, and restoring a used name is still refused", async () => {
		const harness = setup();
		expect((await send(harness, checkPath(), envelope())).body["code"]).toBe("ALLOWED");
		const revoked = p1({
			...POLICY_DOC,
			roles: { ...POLICY_DOC.roles, workspace_editor: POLICY_DOC.roles.workspace_blocked },
		});
		const next = { generation: "acme-gen-2", policyGeneration: "policy-2" };
		harness.service.replaceRegistry(
			harness.registry({
				scopes: [harness.scope("acme", { ...next, policyP1: revoked }), harness.scope("globex")],
			}),
		);
		expect((await send(harness, checkPath(), envelope())).body["code"]).toBe("EXPLICIT_DENY");
		// The earlier bytes are still live through the other scope, but not under the new names.
		expect(() =>
			harness.service.replaceRegistry(
				harness.registry({
					scopes: [
						harness.scope("acme", { ...next, policyP1: POLICY_BYTES }),
						harness.scope("globex"),
					],
				}),
			),
		).toThrow(/generation/);
		expect((await send(harness, checkPath(), envelope())).body["code"]).toBe("EXPLICIT_DENY");
	});
});
