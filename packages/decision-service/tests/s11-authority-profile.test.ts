import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	createMemoryAdapter,
	MEMORY_PROFILE,
	runAuthorityProfileContract,
	serializeP1,
	type AdapterFaults,
	type Directory,
} from "./fixtures/authority-profile-contract.js";
import {
	checkPath,
	cleanup,
	envelope,
	GLOBEX_TOKEN,
	item,
	send,
	setup,
	type Harness,
} from "./helpers.js";

afterEach(cleanup);

const ws = (id: string) => ({ type: "workspace", id });
const org = (id: string) => ({ type: "organization", id });

/**
 * Two tenants whose ids deliberately collide: user `alice`, team `design` and project `p1` exist
 * in both, with conflicting memberships, grants, attributes and context. Only `bob` (acme),
 * `carol` (globex) and `p9` (globex) are unique.
 */
function directory(): Directory {
	return {
		online: true,
		revision: 7,
		tenants: {
			acme: {
				users: {
					alice: { attributes: { department: "eng" } },
					bob: { attributes: { department: "sales" } },
				},
				teams: { design: ["alice"] },
				grants: [
					{
						subject: { type: "team", id: "design" },
						role: "workspace_editor",
						scope: ws("ws1"),
						appliesTo: "descendants",
					},
					{
						subject: { type: "user", id: "bob" },
						role: "workspace_editor",
						scope: ws("ws1"),
						appliesTo: "descendants",
					},
					{
						subject: { type: "user", id: "bob" },
						role: "workspace_blocked",
						scope: ws("ws1"),
						appliesTo: "descendants",
					},
				],
				resources: [
					{
						ref: { type: "project", id: "p1" },
						ancestors: [ws("ws1"), org("org1")],
						attributes: { archived: false },
					},
				],
				context: { region: "eu" },
			},
			globex: {
				users: {
					alice: { attributes: { department: "legal" } },
					carol: { attributes: { department: "eng" } },
				},
				teams: { design: ["carol"], ops: ["alice"] },
				grants: [
					{
						subject: { type: "user", id: "alice" },
						role: "workspace_editor",
						scope: ws("ws9"),
						appliesTo: "descendants",
					},
					{
						subject: { type: "user", id: "carol" },
						role: "workspace_editor",
						scope: ws("ws9"),
						appliesTo: "descendants",
					},
					{
						subject: { type: "team", id: "design" },
						role: "workspace_blocked",
						scope: ws("ws9"),
						appliesTo: "descendants",
					},
				],
				resources: [
					{
						ref: { type: "project", id: "p1" },
						ancestors: [ws("ws9"), org("org9")],
						attributes: { archived: true },
					},
					{
						ref: { type: "project", id: "p9" },
						ancestors: [ws("ws9"), org("org9")],
						attributes: { archived: false },
					},
				],
				context: { region: "us" },
			},
		},
	};
}

/** An advancing source clock shared by the adapter and the contract's observation oracle. */
function sourceClock(): { now: () => number } {
	let time = 1_000;
	return {
		now: () => {
			time += 1;
			return time;
		},
	};
}

async function contract(faults: AdapterFaults = {}): Promise<string[]> {
	const source = directory();
	const clock = sourceClock();
	const violations = await runAuthorityProfileContract(
		createMemoryAdapter(source, clock.now, faults),
		source,
		clock,
	);
	expect(source.online).toBe(true);
	return violations;
}

function mount(harness: Harness, source: Directory, faults: AdapterFaults = {}): void {
	const provider = createMemoryAdapter(source, () => harness.clock.wall, faults);
	harness.service.replaceRegistry(
		harness.registry({
			scopes: ["acme", "globex"].map((scopeId) =>
				harness.scope(scopeId, {
					generation: `${scopeId}-memory-${Object.keys(faults).join("-") || "honest"}`,
					authorityProfileId: MEMORY_PROFILE,
					provider,
				}),
			),
		}),
	);
}

describe("S11 the authority-profile contract", () => {
	test("the honest demonstration adapter meets every clause, despite colliding ids", async () => {
		expect(await contract()).toEqual([]);
	});

	// One negative witness per clause: each faulty adapter breaks one clause, and the contract must
	// report that clause's specific violation (not merely some violation from an unrelated guard).
	const witnesses: [string, AdapterFaults, string][] = [
		["existing pair", { notFoundFor: ["bob"] }, "acme/bob/p1: existing pair not complete"],
		["well-formed P1", { malformedBytes: true }, "acme: not P1 (invalid_json)"],
		[
			"assignments include denies",
			{ dropDenyRoles: ["workspace_blocked"] },
			"acme/bob: assignments incomplete or extra",
		],
		[
			"assignments come from the requested tenant only",
			{ globalGrants: true },
			"acme/alice: assignments incomplete or extra",
		],
		[
			"memberships are present",
			{ dropPrincipals: true },
			"acme/alice: memberships incomplete or extra",
		],
		[
			"memberships come from the requested tenant only",
			{ globalMemberships: true },
			"acme/alice: memberships incomplete or extra",
		],
		["ancestry is ordered", { reverseAncestry: true }, "acme/p1: ancestry incomplete or unordered"],
		[
			"ancestry is complete",
			{ truncateAncestry: true },
			"acme/p1: ancestry incomplete or unordered",
		],
		[
			"resource attributes come from the source",
			{ dropResourceAttributes: true },
			"acme/p1: resource attributes differ from source",
		],
		[
			"subject attributes come from the requested tenant",
			{ globalSubjectAttributes: true },
			"globex/alice: subject attributes differ from source",
		],
		[
			"context comes from the requested tenant",
			{ contextFromTenant: "acme" },
			"globex: context differs from source",
		],
		[
			"observedAtMs is read during the load",
			{ cachedObservedAt: true },
			"acme: observedAtMs is not the load's observation time",
		],
		[
			"sourceRevision is the source revision at load",
			{ frozenRevision: true },
			"acme: sourceRevision is not the source revision at load",
		],
		["scope is echoed", { echoScope: "acme" }, "globex: scope not echoed"],
		["foreign resources are absent", { globalResources: true }, "acme: leaks globex resource p9"],
		["foreign users are absent", { globalUsers: true }, "acme: leaks globex user carol"],
		[
			"missing resources are confirmed absent",
			{ missingAsEmpty: true },
			"acme: missing resource is not confirmed absent",
		],
		[
			"unavailable is not empty",
			{ offlineAsEmpty: true },
			"offline source is not reported unavailable",
		],
		[
			"unavailable is not absence",
			{ offlineAsNotFound: true },
			"offline source is not reported unavailable",
		],
	];
	for (const [clause, faults, violation] of witnesses)
		test(`clause "${clause}" has a negative witness`, async () => {
			expect(await contract(faults)).toContain(violation);
		});

	test("the honest adapter's revision follows source commits", async () => {
		const source = directory();
		const clock = sourceClock();
		const adapter = createMemoryAdapter(source, clock.now);
		const load = () =>
			adapter.load({
				scopeId: "acme",
				actorId: "a",
				subject: { type: "user", id: "alice" },
				resource: { type: "project", id: "p1" },
				permission: "project:read",
				modelId: "m",
				policyGeneration: "g",
				policyDigest: "0".repeat(64),
				requestId: "0".repeat(32),
				signal: new AbortController().signal,
				deadlineMonotonicMs: 0,
			});
		const revisionOf = async (): Promise<unknown> => {
			const result = await load();
			const text = new TextDecoder().decode((result as { bytes: Uint8Array }).bytes);
			return (JSON.parse(text) as Record<string, unknown>)["sourceRevision"];
		};
		expect(await revisionOf()).toBe("r7");
		source.revision = 8;
		expect(await revisionOf()).toBe("r8");
	});

	test("the serialization boundary refuses values it cannot represent exactly", () => {
		for (const value of [
			{ n: 0.1 },
			{ n: 2 ** 53 },
			{ n: -0 },
			{ d: new Date(0) },
			{ u: undefined },
			[() => 1],
		])
			expect(() => serializeP1(value)).toThrow(TypeError);
		expect(new TextDecoder().decode(serializeP1({ a: [1, "x", null, true] }))).toBe(
			'{"a":[1,"x",null,true]}',
		);
	});
});

describe("S11 the service over the demonstration adapter", () => {
	test("memberships, denies and isolation reach Core as loaded, with colliding ids kept apart", async () => {
		const harness = setup();
		const source = directory();
		mount(harness, source);
		const alice = await send(harness, checkPath(), envelope());
		expect(alice.body["code"]).toBe("ALLOWED");
		const bob = await send(
			harness,
			checkPath(),
			envelope(item({ subject: { type: "user", id: "bob" } })),
		);
		expect(bob.body["code"]).toBe("EXPLICIT_DENY");
		const crossScope = await send(
			harness,
			checkPath(),
			envelope(item({ resource: { type: "project", id: "p9" } })),
		);
		expect([crossScope.status, crossScope.body["error"]]).toEqual([
			403,
			"subject_or_resource_unavailable",
		]);
		// globex's alice is a different user: no `design` membership, her own editor grant.
		const globexAlice = await send(harness, checkPath("globex"), envelope(), {
			token: GLOBEX_TOKEN,
		});
		expect(globexAlice.body["code"]).toBe("ALLOWED");
		// globex's `design` team is a different group, with a deny.
		const carol = await send(
			harness,
			checkPath("globex"),
			envelope(
				item({ subject: { type: "user", id: "carol" }, resource: { type: "project", id: "p9" } }),
			),
			{ token: GLOBEX_TOKEN },
		);
		expect(carol.body["code"]).toBe("EXPLICIT_DENY");
		source.online = false;
		const offline = await send(harness, checkPath(), envelope());
		expect([offline.status, offline.body["error"]]).toEqual([503, "authority_unavailable"]);
	});

	test("the service cannot detect a dishonest complete document; only qualification can", async () => {
		const harness = setup();
		mount(harness, directory(), { dropDenyRoles: ["workspace_blocked"] });
		const bob = await send(
			harness,
			checkPath(),
			envelope(item({ subject: { type: "user", id: "bob" } })),
		);
		// This is the residual trusted-producer assumption, made visible rather than hidden.
		expect(bob.body["code"]).toBe("ALLOWED");
	});

	test("the package documentation names the residual trusted-producer assumption", () => {
		const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
		expect(readme).toContain(
			"cannot prove that a trusted adapter's `complete: true` document is complete",
		);
		expect(readme).toContain("demonstration only");
		expect(readme).toContain("CHOSEN, NOT MEASURED");
	});
});
