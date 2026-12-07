import { expect, test } from "bun:test";
import {
	createDecisionEvent,
	definePolicy,
	trustedResource,
	type ResourceRef,
} from "@rolebook/core";
import {
	checkDelegated,
	createDelegationGrantService,
	createDelegationGrantModel,
	createDelegationFactRegistry,
	type DecisionEventStore,
	type DelegationGrantSession,
	type DelegatedCheckInput,
} from "@rolebook/sharing";
import type {
	StrictCheckAdapter,
	TelemetryCheckAdapter,
} from "@rolebook/sharing/internal/delegation";

export function decisionStoreScenarios<Tx extends { query(sql: string): Promise<unknown> }>(
	store: StrictCheckAdapter<Tx> &
		TelemetryCheckAdapter<Tx> & { decisionEvents: DecisionEventStore },
	run: <T>(fn: (session: DelegationGrantSession) => Promise<T>) => Promise<T>,
	eventTable: string,
) {
	test("decision events are idempotent, tenant scoped and pruned independently", async () => {
		const { decisionEvents } = store;
		const event = createDecisionEvent({
			surface: "core",
			tenantId: "events-tenant",
			actor: { type: "user", id: "owner" },
			resource: { type: "document", id: "one" },
			operation: "document:read",
			evaluatedAt: 1,
			guarantee: "best-effort",
			outcome: "allowed",
			code: "ALLOWED",
		});
		const options = { signal: new AbortController().signal };
		await decisionEvents.append(event, options);
		await decisionEvents.append(event, options);
		await expect(
			decisionEvents.append({ ...event, operation: "other" }, options),
		).rejects.toThrow();
		expect(await decisionEvents.read({ tenantId: "events-tenant", limit: 1 })).toEqual([event]);
		expect(await decisionEvents.read({ tenantId: "elsewhere", limit: 1 })).toEqual([]);
		await expect(decisionEvents.read({ tenantId: "", limit: 1 })).rejects.toThrow();
		await expect(decisionEvents.read({ tenantId: "events-tenant", limit: 201 })).rejects.toThrow();
		expect(await decisionEvents.pruneDecisionEvents({ olderThan: 2 })).toBe(1);
	});
	test("strict delegated decisions share the authority transaction", async () => {
		const tenantId = "strict-tenant";
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
			},
		});
		const service = createDelegationGrantService({
			model: createDelegationGrantModel({
				delegableOperations: [{ profile: "check", permission: "document:read" }],
			}),
			registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
			receivingAudience: "app",
		});
		const owner = { type: "user", id: "owner" },
			actor = { type: "service", id: "agent" },
			resource = trustedResource({ type: "document", id: "one" }),
			resolveAnchor = async () => ({ incarnationId: "inc-one" }),
			eligible = async () => true;
		const issued = await run((session) =>
			service.issueRoot({
				session,
				tenantId,
				trustedActor: owner,
				dispatch: { mode: "direct" },
				policy,
				eligible,
				resolveAnchor,
				request: {
					delegate: actor,
					audience: "app",
					maxOnwardHops: 0,
					bounds: {
						operations: [
							{
								profile: "check",
								permission: "document:read",
								fields: { resourceWide: true, exact: [] },
							},
						],
						modes: ["check"],
						anchors: [{ resource: resource.ref, incarnationId: "inc-one", appliesTo: "self" }],
						notBefore: Date.now() - 60000,
						expiresAt: Date.now() + 60000,
					},
				},
			}),
		);
		if (!issued.ok) throw Error(issued.reason);
		const input: Omit<DelegatedCheckInput, "session"> = {
			service,
			policy,
			tenantId,
			trustedActor: actor,
			dispatch: {
				mode: "delegated",
				representedSubject: owner,
				actor,
				grantId: issued.grant.id,
				audience: "app",
			},
			tuple: {
				resource: resource.ref,
				permission: "document:read",
				incarnationId: "inc-one",
				ancestry: [],
			},
			resource,
			resolveAnchor,
			eligible,
			loadPartyBinding: async (p: ResourceRef) => ({
				subject: p,
				assignments:
					p.id === owner.id
						? [{ subject: p, role: "reader", scope: { resource: resource.ref, appliesTo: "self" } }]
						: [],
			}),
		};
		let completedBindings = 0;
		const timedOut = await store.checkDelegatedStrict(
			() => ({
				...input,
				async loadPartyBinding(party, facts) {
					await Bun.sleep(250);
					completedBindings++;
					return input.loadPartyBinding(party, facts);
				},
			}),
			{ deadlineMs: 200 },
		);
		expect(timedOut.code).toBe("UNAVAILABLE");
		expect(completedBindings).toBe(1);
		expect(await store.decisionEvents.read({ tenantId, limit: 10 })).toEqual([]);
		const delivered = Promise.withResolvers<string>();
		const observed = await store.checkDelegatedWithTelemetry(() => input, {
			async append(event, options) {
				await store.decisionEvents.append(event, options);
				delivered.resolve(event.code);
				throw new Error("host telemetry failure");
			},
		});
		expect(observed.code).toBe("ALLOWED");
		expect(await delivered.promise).toBe("ALLOWED");
		expect(await store.decisionEvents.read({ tenantId, limit: 10 })).toMatchObject([
			{ guarantee: "best-effort", actor, subject: owner, code: "ALLOWED" },
		]);
		expect((await service.checkStrict(store, () => input)).code).toBe("ALLOWED");
		expect(
			(await store.checkDelegatedStrict(() => ({ ...input, eligible: async () => false }))).code,
		).toBe("REFUSED");
		const events = await store.decisionEvents.read({ tenantId, limit: 10 });
		expect(events).toHaveLength(3);
		expect(events.find((e) => e.code === "ALLOWED" && e.guarantee === "strict")).toMatchObject({
			actor,
			subject: owner,
			delegationChain: [{ grantId: issued.grant.id, revision: 1 }],
			resource: resource.ref,
			guarantee: "strict",
		});
		await expect(
			run(async (session) => {
				if (!session.decisionEvents) throw Error("missing transaction evidence");
				expect(
					(
						await checkDelegated({
							...input,
							session,
							decisionAudit: { mode: "strict", session: session.decisionEvents },
						})
					).code,
				).toBe("ALLOWED");
				throw Error("rollback");
			}),
		).rejects.toThrow("rollback");
		expect(
			await run((session) =>
				checkDelegated({
					...input,
					session,
					decisionAudit: {
						mode: "strict",
						session: {
							append: async () => {
								throw Error("external sink called");
							},
						},
					},
				}),
			),
		).toMatchObject({ code: "UNAVAILABLE" });
		// Dropping the sink relation inside the authority transaction must itself roll back.
		expect(
			(
				await store.checkDelegatedStrict(async (tx) => {
					await tx.query(`DROP TABLE ${eventTable}`);
					return input;
				})
			).code,
		).toBe("UNAVAILABLE");
		expect(await store.decisionEvents.read({ tenantId, limit: 10 })).toEqual(events);
		for (const field of ["", "a".repeat(8200)]) {
			const load = () => ({ ...input, tuple: { ...input.tuple, field } });
			expect((await store.checkDelegatedStrict(load)).code).toBe("REFUSED");
			const rows = await store.decisionEvents.read({ tenantId, limit: 10 });
			expect(rows.filter((e) => e.code === "REFUSED")).toHaveLength(field === "" ? 2 : 3);
			expect(rows.every((e) => e.field === undefined)).toBe(true);
			const recorded = Promise.withResolvers<import("@rolebook/core").DecisionEvent>();
			expect(
				(await store.checkDelegatedWithTelemetry(load, { append: recorded.resolve })).code,
			).toBe("REFUSED");
			const event = await recorded.promise;
			expect(event.code).toBe("REFUSED");
			expect(event.field).toBeUndefined();
		}
		const beforeCommitFailure = await store.decisionEvents.read({ tenantId, limit: 10 });
		// The insert and the evidence append both succeed. Only the driver's COMMIT fails.
		expect(
			(
				await store.checkDelegatedStrict(async (tx) => {
					await tx.query("CREATE TABLE commit_fail_parent (id INTEGER PRIMARY KEY)");
					await tx.query(
						"CREATE TABLE commit_fail_child (id INTEGER REFERENCES commit_fail_parent(id) DEFERRABLE INITIALLY DEFERRED)",
					);
					await tx.query("INSERT INTO commit_fail_child VALUES (1)");
					return input;
				})
			).code,
		).toBe("UNAVAILABLE");
		expect(await store.decisionEvents.read({ tenantId, limit: 10 })).toEqual(beforeCommitFailure);
	});
}
