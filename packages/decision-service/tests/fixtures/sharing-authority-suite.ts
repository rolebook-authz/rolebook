// The qualification suite both engine test files run: the contract against the honest provider,
// one faulty-adapter negative witness per clause, and an end-to-end check through the service.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDecisionService } from "../../src/index.js";
import type { DecisionService, Registry, ScopeDeployment } from "../../src/index.js";
import {
	ALICE_TOKEN,
	checkPath,
	envelope,
	fakeVerifier,
	GLOBEX_TOKEN,
	item,
	json,
	post,
} from "../helpers.js";
import {
	type Fault,
	FAULT_CLAUSES,
	faultyProvider,
	LIVE_GENERATION,
	MODEL_ID,
	POLICY_BYTES,
	profileFor,
	runSharingAuthorityContract,
	withOffline,
} from "./sharing-authority-contract.js";
import type { EngineDatabase } from "./sharing-authority-engines.js";

function registry(database: EngineDatabase): Registry {
	const scope = (scopeId: string): ScopeDeployment => ({
		scopeId,
		generation: `${scopeId}-sharing-1`,
		modelId: MODEL_ID,
		policyGeneration: LIVE_GENERATION,
		policyP1: POLICY_BYTES,
		authorityProfileId: profileFor(database.engine, scopeId),
		provider: database.provider,
		maxFactAgeMs: 5000,
	});
	return {
		grants: [
			{
				credentialId: "cred-alice",
				actorId: "svc-alice",
				scopeId: "acme",
				operations: ["check", "check_batch"],
				subjectSelector: { kind: "any_in_scope" },
			},
			{
				credentialId: "cred-alice",
				actorId: "svc-alice",
				scopeId: "nested",
				operations: ["check", "check_batch"],
				subjectSelector: { kind: "any_in_scope" },
			},
			{
				credentialId: "cred-globex",
				actorId: "svc-globex",
				scopeId: "globex",
				operations: ["check", "check_batch"],
				subjectSelector: { kind: "any_in_scope" },
			},
		],
		scopes: [scope("acme"), scope("globex"), scope("nested")],
	};
}

async function check(
	service: DecisionService,
	scopeId: string,
	resourceId: string,
	token = ALICE_TOKEN,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await service.fetch(
		post(checkPath(scopeId), envelope(item({ resource: { type: "project", id: resourceId } })), {
			token,
		}),
	);
	return { status: response.status, body: await json(response) };
}

export function sharingAuthorityQualification(
	name: string,
	open: () => Promise<EngineDatabase>,
): void {
	describe(`${name} Sharing authority provider qualification`, () => {
		let database: EngineDatabase;
		beforeAll(async () => {
			database = await open();
		}, 60_000);
		afterAll(async () => {
			await database.close();
		});

		test("the honest provider meets every clause of the contract", async () => {
			expect(await runSharingAuthorityContract(database)).toEqual([]);
		}, 60_000);

		for (const fault of Object.keys(FAULT_CLAUSES) as Fault[])
			test(`the contract catches the faulty adapter: ${fault}`, async () => {
				const violations = await runSharingAuthorityContract(
					withOffline(database, (provider) => faultyProvider(provider, fault, database.engine)),
				);
				for (const clause of FAULT_CLAUSES[fault])
					expect(violations.some((violation) => violation.startsWith(clause))).toBe(true);
			}, 60_000);

		test("end to end through the decision service", async () => {
			const service = createDecisionService({
				clock: { wallNowMs: () => Date.now(), monotonicNowMs: () => performance.now() },
				randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
				credentialVerifier: fakeVerifier(),
				initialRegistry: registry(database),
			});
			try {
				// alice is an editor of acme's p1.
				expect(await check(service, "acme", "p1")).toMatchObject({
					status: 200,
					body: { kind: "decision", allowed: true, code: "ALLOWED" },
				});
				// alice owns acme's p2, but her team holds a deny membership on it.
				expect(await check(service, "acme", "p2")).toMatchObject({
					status: 200,
					body: { allowed: false, code: "EXPLICIT_DENY" },
				});
				// The same ids in globex answer from globex's rows: alice owns p1 there, but ops is blocked.
				expect(await check(service, "globex", "p1", GLOBEX_TOKEN)).toMatchObject({
					status: 200,
					body: { allowed: false, code: "EXPLICIT_DENY" },
				});
				// p9 exists only in globex.
				expect(await check(service, "acme", "p9")).toMatchObject({
					status: 403,
					body: { kind: "no_decision", error: "subject_or_resource_unavailable" },
				});
				// alice may read p1 herself, but a parent of her team is blocked. The provider does not
				// read team graphs, so it has no answer rather than an allow without that deny.
				expect(await check(service, "nested", "p1")).toMatchObject({
					status: 503,
					body: { kind: "no_decision", error: "authority_unavailable" },
				});
				// A policy activation moves the live generation away from the pinned one.
				await database.activate(Number(LIVE_GENERATION) + 1);
				try {
					expect(await check(service, "acme", "p1")).toMatchObject({
						status: 503,
						body: { kind: "no_decision", error: "authority_unavailable" },
					});
				} finally {
					await database.activate(Number(LIVE_GENERATION));
				}
			} finally {
				await service.close();
			}
		});
	});
}
