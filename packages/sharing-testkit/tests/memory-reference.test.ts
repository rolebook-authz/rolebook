import { describe, expect, spyOn, test } from "bun:test";
import {
	type ApplyMutationRequest,
	capturePruneSettledRecordsInput,
	type MemorySharingAdapter,
	pruneCutoffs,
	pruneResult,
	type SharingAdapter,
	type SharingAuditEvent,
} from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	type SharingAdapterContractSubject,
	sharingAdapterContract,
	sharingOwnerInventoryContract,
	sharingAdapterContractTenants,
	sharingPreviewContract,
} from "../src/index.js";
import { referenceFactory } from "./reference-fixture.js";

/**
 * Runs every contract case against the reference in-memory adapter from the built
 * `@rolebook/sharing` package, as a consumer would. Each case must pass end to end, so a case
 * that throws in its own setup or never reaches its assertions fails here, and the package's
 * coverage gate sees the contract source a consumer's adapter suite would execute.
 */

const { primary: tenantA } = sharingAdapterContractTenants;

describe("reference memory adapter satisfies the sharing adapter contract", () => {
	const factory = referenceFactory();
	for (const contract of [
		...sharingAdapterContract(factory),
		...sharingOwnerInventoryContract(factory),
		...sharingPreviewContract(factory),
	]) {
		test(contract.name, contract.run);
	}
});

describe("the fence contract case judges adapters with a lifecycle transaction seam", () => {
	const fenceCase = (factory: SharingAdapterContractFactory) => {
		const found = sharingAdapterContract(factory).find((contract) =>
			contract.name.startsWith("treats a non-boolean fence"),
		);
		if (!found) throw new Error("fence contract case is missing");
		return found;
	};
	// A minimal seam over the memory adapter: the fence is consulted through readAccess, so the
	// same callbacks the fixture toggles decide whether the application callback runs.
	const seam = (honest: boolean) => (memory: MemorySharingAdapter) => ({
		...memory,
		withLifecycleTransaction: <T>(operation: (transaction: undefined) => Promise<T>) =>
			operation(undefined),
		async resourceDeletedInTransaction(
			_transaction: undefined,
			input: {
				readonly tenantId: string;
				readonly resourceId: string;
				readonly actor: SharingAdapterContractSubject;
				readonly requiredEligibleSubjects: readonly SharingAdapterContractSubject[];
				readonly idempotencyKey: string;
				readonly occurredAt: Date;
				deleteResource(transaction: undefined): Promise<"applied">;
			},
		) {
			if (honest) {
				const eligible = await memory.readAccess({
					tenantId: input.tenantId,
					resourceId: input.resourceId,
					requiredEligibleSubjects: input.requiredEligibleSubjects,
				});
				if (!eligible) return "identity_ineligible" as const;
			}
			await input.deleteResource(undefined);
			return memory.resourceDeleted({
				tenantId: input.tenantId,
				resourceId: input.resourceId,
				actor: input.actor,
				idempotencyKey: input.idempotencyKey,
				occurredAt: input.occurredAt,
			});
		},
	});

	test("accepts a seam that consults the fence before the application callback", async () => {
		await fenceCase(referenceFactory(seam(true))).run();
	});

	test("rejects a seam that runs the application callback despite a failed fence", async () => {
		await expect(fenceCase(referenceFactory(seam(false))).run()).rejects.toThrow(
			"a lifecycle delete must fail closed on a non-boolean fence result",
		);
	});
});

describe("the lookup contract judges what a move leaves at the source", () => {
	const lookupCase = (factory: SharingAdapterContractFactory) => {
		const found = sharingAdapterContract(factory).find((contract) =>
			contract.name.startsWith("answers not_found, never proof of absence"),
		);
		if (!found) throw new Error("lookup contract case is missing");
		return found;
	};

	test("accepts a move that removes the source key's records", async () => {
		// The reference adapter does not move; this one claims a move by deleting the source key,
		// which removes its idempotency records as a real move does.
		const mover = referenceFactory((memory) => ({
			...memory,
			async resourceMoved(input) {
				return memory.resourceDeleted({
					tenantId: input.fromTenantId,
					resourceId: input.resourceId,
					actor: input.actor,
					idempotencyKey: input.idempotencyKey,
					occurredAt: input.occurredAt,
				});
			},
		}));
		await lookupCase(mover).run();
	});

	test("clears a key through the lifecycle seam when standalone delete and move are unsupported", async () => {
		// The memory adapter behind the lifecycle seam the SQL adapters offer: standalone calls are
		// unsupported, and the seam's delete and move clear the source key as a real one does.
		const seamed = referenceFactory((memory) => {
			const clear = (
				input: {
					readonly actor: SharingAdapterContractSubject;
					readonly idempotencyKey: string;
					readonly occurredAt: Date;
					readonly resourceId: string;
				},
				tenantId: string,
			) =>
				memory.resourceDeleted({
					tenantId,
					resourceId: input.resourceId,
					actor: input.actor,
					idempotencyKey: input.idempotencyKey,
					occurredAt: input.occurredAt,
				});
			return {
				...memory,
				resourceDeleted: async () => "unsupported" as const,
				resourceMoved: async () => "unsupported" as const,
				withLifecycleTransaction: <T>(operation: (transaction: undefined) => Promise<T>) =>
					operation(undefined),
				async resourceDeletedInTransaction(
					_transaction: undefined,
					input: Parameters<typeof clear>[0] & {
						readonly tenantId: string;
						deleteResource(transaction: undefined): Promise<"applied">;
					},
				) {
					await input.deleteResource(undefined);
					return clear(input, input.tenantId);
				},
				async resourceMovedInTransaction(
					_transaction: undefined,
					input: Parameters<typeof clear>[0] & {
						readonly fromTenantId: string;
						moveResource(transaction: undefined): Promise<"applied" | "conflict">;
					},
				) {
					if ((await input.moveResource(undefined)) !== "applied") return "conflict" as const;
					return clear(input, input.fromTenantId);
				},
			};
		});
		const moves: string[] = [];
		const factory: SharingAdapterContractFactory = {
			async create() {
				const fixture = await seamed.create();
				return {
					...fixture,
					deleteApplicationResource: () => undefined,
					grantTenantEligibility: () => undefined,
					moveApplicationResource: ({ resourceId }) => {
						moves.push(resourceId);
						return "applied" as const;
					},
				};
			},
		};
		await lookupCase(factory).run();
		expect(moves).toEqual(["project_1"]);
	});

	test("rejects a move that leaves the source key's records readable", async () => {
		const leaky = referenceFactory((memory) => ({
			...memory,
			async resourceMoved() {
				return "applied" as const;
			},
		}));
		await expect(lookupCase(leaky).run()).rejects.toThrow(
			"a record the move cleared at the source is not found",
		);
	});
});

describe("the contract judges adapters that skip a storage-side check", () => {
	const contractCase = (factory: SharingAdapterContractFactory, prefix: string) => {
		const found = sharingAdapterContract(factory).find((contract) =>
			contract.name.startsWith(prefix),
		);
		if (!found) throw new Error(`contract case "${prefix}" is missing`);
		return found;
	};

	test("rejects an adapter that drops requiredAuthorizationFacts before its fences", async () => {
		const dropsFacts = referenceFactory((memory) => ({
			...memory,
			applyMutation: (input) => memory.applyMutation({ ...input, requiredAuthorizationFacts: [] }),
		}));
		await expect(
			contractCase(dropsFacts, "treats a non-boolean fact-revalidation result").run(),
		).rejects.toThrow(
			"applyMutation must fail closed on a non-boolean fact-revalidation result although every subject is eligible",
		);
	});

	test("rejects an adapter whose readInvitation ignores the resource it is asked about", async () => {
		const unscopedLookup = referenceFactory((memory) => {
			const issuedOn = new Map<string, string>();
			return {
				...memory,
				applyMutation(input) {
					if (input.mutation.kind === "issueInvitation")
						issuedOn.set(input.mutation.invitation.id, input.resourceId);
					return memory.applyMutation(input);
				},
				readInvitation: (input) =>
					memory.readInvitation({
						...input,
						resourceId: issuedOn.get(input.invitationId) ?? input.resourceId,
					}),
			};
		});
		await expect(
			contractCase(unscopedLookup, "scopes invitation lookup and consumption").run(),
		).rejects.toThrow("readInvitation must not find an invitation through another resource");
	});

	test("rejects an adapter that consumes an invitation wherever it was issued", async () => {
		const unscopedConsume = referenceFactory((memory) => {
			const issuedOn = new Map<string, string>();
			const origin = (input: {
				readonly resourceId: string;
				readonly mutation: { kind: string };
			}) =>
				input.mutation.kind === "consumeInvitation" && "invitationId" in input.mutation
					? (issuedOn.get(String(input.mutation.invitationId)) ?? input.resourceId)
					: input.resourceId;
			return {
				...memory,
				async applyMutation(input) {
					if (input.mutation.kind === "issueInvitation")
						issuedOn.set(input.mutation.invitation.id, input.resourceId);
					const resourceId = origin(input);
					const state = await memory.readAccess({
						tenantId: input.tenantId,
						resourceId,
						requiredEligibleSubjects: [],
					});
					return memory.applyMutation({
						...input,
						resourceId,
						expectedResourceVersion: state?.resourceVersion ?? input.expectedResourceVersion,
						expectedSharingRevision: state?.sharingRevision ?? input.expectedSharingRevision,
					});
				},
				readInvitation: (input) =>
					memory.readInvitation({
						...input,
						resourceId: issuedOn.get(input.invitationId) ?? input.resourceId,
					}),
			};
		});
		await expect(
			contractCase(unscopedConsume, "scopes invitation lookup and consumption").run(),
		).rejects.toThrow("an invitation must not be accepted on a resource it was not issued for");
	});

	test("rejects an adapter that consumes an invitation for whoever presents it", async () => {
		const noRecipientFence = referenceFactory((memory) => ({
			...memory,
			applyMutation: (input) =>
				memory.applyMutation(
					input.mutation.kind === "consumeInvitation" && input.mutation.recipient.type === "subject"
						? {
								...input,
								mutation: { ...input.mutation, subject: input.mutation.recipient.subject },
							}
						: input,
				),
		}));
		await expect(
			contractCase(noRecipientFence, "refuses an adapter-level invitation consume").run(),
		).rejects.toThrow(
			"applyMutation must refuse a consume whose subject is not the stored recipient",
		);
	});

	test("rejects an adapter that drops a grant's expiry", async () => {
		const permanentGrants = referenceFactory((memory) => ({
			...memory,
			applyMutation: (input) =>
				memory.applyMutation(
					input.mutation.kind === "grantRole"
						? {
								...input,
								mutation: {
									kind: "grantRole",
									subject: input.mutation.subject,
									role: input.mutation.role,
								},
							}
						: input,
				),
		}));
		await expect(
			contractCase(permanentGrants, "stores and expires a time-limited grant").run(),
		).rejects.toThrow("every read must return the exact expiry the grant stored");
	});

	test("rejects a prune that ignores its tenant scope", async () => {
		const unscopedPrune = referenceFactory((memory) => ({
			...memory,
			pruneSettledRecords: (input: Parameters<MemorySharingAdapter["pruneSettledRecords"]>[0]) =>
				memory.pruneSettledRecords({ ...input, scope: { allTenants: true } }),
		}));
		await expect(
			contractCase(
				unscopedPrune,
				"prunes settled idempotency records and invitations without changing access",
			).run(),
		).rejects.toThrow("another tenant's prune must delete no idempotency");
	});

	test("passes an adapter without pruneSettledRecords and warns once that the case did not run", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const warnings = warn.mock.calls;
		// Twice: the second run must not warn again.
		for (let run = 0; run < 2; run += 1) {
			await contractCase(
				referenceFactory((memory) => {
					const { pruneSettledRecords: _omitted, ...withoutPruning } = memory;
					return withoutPruning;
				}),
				"prunes settled idempotency records and invitations without changing access",
			).run();
		}
		warn.mockRestore();
		expect(warnings).toHaveLength(1);
		expect(String(warnings[0]?.[0])).toContain("offers no pruneSettledRecords");
	});

	test("rejects a prune that ignores its cutoffs while reporting honest ones", async () => {
		// Whenever the call names a retention, prunes as if a year had passed, so pending and recent
		// records go too, but reports the cutoffs an honest adapter would: only the survivor checks
		// can expose it. Default calls stay honest, so the defaults check does not catch it first.
		const eagerPrune = referenceFactory((memory, clock) => ({
			...memory,
			async pruneSettledRecords(input: Parameters<MemorySharingAdapter["pruneSettledRecords"]>[0]) {
				if (input.kinds === undefined) return memory.pruneSettledRecords(input);
				const honest = clock.now().getTime();
				const cutoffs = pruneCutoffs(capturePruneSettledRecordsInput(input), honest);
				clock.set(new Date(honest + 365 * 86_400_000));
				try {
					return { ...(await memory.pruneSettledRecords(input)), cutoffs };
				} finally {
					clock.set(new Date(honest));
				}
			},
		}));
		await expect(
			contractCase(
				eagerPrune,
				"prunes settled idempotency records and invitations without changing access",
			).run(),
		).rejects.toThrow("the pending invitation must survive");
	});

	test("rejects a prune whose all-tenants scope matches nothing", async () => {
		// As a filter built from an absent tenant ID (`tenant_id = NULL`) would.
		const emptyAllTenants = referenceFactory((memory, clock) => ({
			...memory,
			async pruneSettledRecords(input: Parameters<MemorySharingAdapter["pruneSettledRecords"]>[0]) {
				if (!("allTenants" in input.scope)) return memory.pruneSettledRecords(input);
				const request = capturePruneSettledRecordsInput(input);
				return pruneResult(request, pruneCutoffs(request, clock.now().getTime()), {
					idempotency: 0,
					invitations: 0,
				});
			},
		}));
		await expect(
			contractCase(
				emptyAllTenants,
				"prunes settled idempotency records and invitations without changing access",
			).run(),
		).rejects.toThrow("the default all-tenants call must prune records past 30 days");
	});

	test("rejects a prune whose invitation deletes take their audit events along", async () => {
		// As a cascading foreign key from audit rows to invitations would.
		const cascadingAudit = referenceFactory((memory) => ({
			...memory,
			async listAuditEvents(input: Parameters<MemorySharingAdapter["listAuditEvents"]>[0]) {
				const page = await memory.listAuditEvents(input);
				if (!page) return page;
				const events = [];
				for (const event of page.events) {
					const invitationId = event.invitationId;
					if (
						invitationId !== undefined &&
						!(await memory.readInvitation({
							tenantId: input.tenantId,
							resourceId: input.resourceId,
							invitationId,
						}))
					) {
						continue;
					}
					events.push(event);
				}
				return { ...page, events };
			},
		}));
		await expect(
			contractCase(
				cascadingAudit,
				"prunes settled idempotency records and invitations without changing access",
			).run(),
		).rejects.toThrow(
			"pruning must leave the sharing revision, access, and audit history unchanged",
		);
	});

	test("rejects a prune that bumps the sharing revision", async () => {
		let prunes = 0n;
		const bumpingPrune = referenceFactory((memory) => ({
			...memory,
			pruneSettledRecords: (input: Parameters<MemorySharingAdapter["pruneSettledRecords"]>[0]) => {
				prunes += 1n;
				return memory.pruneSettledRecords(input);
			},
			async readAccess(input: Parameters<MemorySharingAdapter["readAccess"]>[0]) {
				const access = await memory.readAccess(input);
				return (
					access && { ...access, sharingRevision: String(BigInt(access.sharingRevision) + prunes) }
				);
			},
		}));
		await expect(
			contractCase(
				bumpingPrune,
				"prunes settled idempotency records and invitations without changing access",
			).run(),
		).rejects.toThrow(
			"pruning must leave the sharing revision, access, and audit history unchanged",
		);
	});

	test("rejects a prune that changes a membership's expiry", async () => {
		let pruned = false;
		const expiringPrune = referenceFactory((memory) => ({
			...memory,
			async pruneSettledRecords(input: Parameters<MemorySharingAdapter["pruneSettledRecords"]>[0]) {
				// Only a prune that ran: the refused calls before the first snapshot must not count.
				const result = await memory.pruneSettledRecords(input);
				pruned = true;
				return result;
			},
			async readAccess(input: Parameters<MemorySharingAdapter["readAccess"]>[0]) {
				const access = await memory.readAccess(input);
				if (!access || !pruned) return access;
				return {
					...access,
					memberships: access.memberships.map((membership) => ({
						...membership,
						expiresAt: new Date(Date.UTC(2099, 0, 1)),
					})),
				};
			},
		}));
		await expect(
			contractCase(
				expiringPrune,
				"prunes settled idempotency records and invitations without changing access",
			).run(),
		).rejects.toThrow(
			"pruning must leave the sharing revision, access, and audit history unchanged",
		);
	});

	test("rejects an audit listing that ignores the tenant", async () => {
		const crossTenantAudit = referenceFactory((memory) => ({
			...memory,
			async listAuditEvents(input) {
				const own = await memory.listAuditEvents(input);
				const other = await memory.listAuditEvents({
					...input,
					tenantId: sharingAdapterContractTenants.secondary,
				});
				return own && other && input.tenantId === tenantA && input.cursor === undefined
					? { events: [...own.events, ...other.events].slice(0, input.limit), exhausted: true }
					: own;
			},
		}));
		await expect(
			contractCase(crossTenantAudit, "keeps audit history to its own tenant and resource").run(),
		).rejects.toThrow("a listing must hold only its own tenant's events");
	});

	test("rejects an adapter that reads sharing state across tenants", async () => {
		const crossTenantReads = referenceFactory((memory) => ({
			...memory,
			readAccess: (input) => memory.readAccess({ ...input, tenantId: tenantA }),
		}));
		await expect(
			contractCase(crossTenantReads, "tenant-scopes authorization").run(),
		).rejects.toThrow("readAccess must not find a resource through another tenant");
	});
});

describe("the lifecycle contract case judges adapters that claim atomic moves", () => {
	const lifecycleCase = (factory: SharingAdapterContractFactory) => {
		const found = sharingAdapterContract(factory).find((contract) =>
			contract.name.startsWith("fails closed after resource deletion"),
		);
		if (!found) throw new Error("lifecycle contract case is missing");
		return found;
	};

	/**
	 * A stand-in for an atomic cross-tenant move, built from the memory adapter's public API: the
	 * destination is seeded with the source's resource and owner only, the source key is removed,
	 * and the destination's sharing revision is advanced past the source's. `seed()` always starts
	 * a resource at revision 1 and exposes no way to seed a higher one, so the stand-in advances it
	 * the only public way, through applied mutations: grant/revoke pairs of a throwaway subject,
	 * fenced by no subject, which leave no membership behind. The memory adapter therefore records
	 * those pairs and a `resource.deleted` event where a real seam records `resource.moved`; the
	 * lifecycle case does not judge the move's audit. The options reproduce unfaithful moves.
	 */
	const moveStandIn =
		(options: { readonly carryMemberships?: boolean; readonly advanceRevision?: boolean } = {}) =>
		(memory: MemorySharingAdapter): SharingAdapter => ({
			...memory,
			async resourceMoved(input) {
				const { toTenantId: tenantId, resourceId } = input;
				const source = await memory.readAccess({
					tenantId: input.fromTenantId,
					resourceId,
					requiredEligibleSubjects: [],
				});
				if (!source) return "not_found";
				memory.seed({
					tenantId,
					resourceId,
					resource: source.resource,
					owner: source.ownership.subject,
					createdAt: source.ownership.createdAt,
					createdBy: source.ownership.createdBy,
					resourceVersion: (BigInt(source.resourceVersion) + 1n).toString(),
					memberships: options.carryMemberships ? source.memberships : [],
				});
				await memory.resourceDeleted({
					tenantId: input.fromTenantId,
					resourceId,
					actor: input.actor,
					idempotencyKey: input.idempotencyKey,
					occurredAt: input.occurredAt,
				});
				if (options.advanceRevision === false) return "applied";
				const bump = { type: "user", id: "move-revision-bump" };
				const mutate = async (
					mutation: ApplyMutationRequest["mutation"],
					action: "member.granted" | "member.revoked",
					idempotencyKey: string,
				): Promise<string> => {
					const current = await memory.readAccess({
						tenantId,
						resourceId,
						requiredEligibleSubjects: [],
					});
					if (!current) throw new Error("the destination resource vanished during the move");
					const result = await memory.applyMutation({
						tenantId,
						resourceId,
						expectedResourceVersion: current.resourceVersion,
						expectedSharingRevision: current.sharingRevision,
						actor: input.actor,
						requiredEligibleSubjects: [],
						requiredAuthorizationFacts: [],
						mutation,
						audit: {
							id: idempotencyKey,
							tenantId,
							resourceType: current.resource.ref.type,
							resourceId,
							actor: input.actor,
							subject: bump,
							action,
							occurredAt: input.occurredAt,
							idempotencyKey,
						},
						idempotencyKey,
						idempotencyFingerprint: idempotencyKey,
					});
					if (result.status !== "applied") {
						throw new Error(`the revision bump ${idempotencyKey} returned ${result.status}`);
					}
					return result.sharingRevision;
				};
				let revision = "1";
				for (let step = 0; BigInt(revision) <= BigInt(source.sharingRevision); step += 1) {
					await mutate(
						{ kind: "grantRole", subject: bump, role: "viewer" },
						"member.granted",
						`move-bump-grant-${step}`,
					);
					revision = await mutate(
						{ kind: "revokeMember", subject: bump },
						"member.revoked",
						`move-bump-revoke-${step}`,
					);
				}
				return "applied";
			},
		});

	test("accepts a move that re-attaches only the owner at the destination with an advanced revision", async () => {
		await lifecycleCase(referenceFactory(moveStandIn())).run();
	});

	test("rejects a delete that reports itself as an applied move", async () => {
		// Removing the source key satisfies every source-side assertion; only the destination
		// read tells a move from a delete.
		const deleting = referenceFactory((memory) => ({
			...memory,
			async resourceMoved(input) {
				const removed = await memory.resourceDeleted({
					tenantId: input.fromTenantId,
					resourceId: input.resourceId,
					actor: input.actor,
					idempotencyKey: input.idempotencyKey,
					occurredAt: input.occurredAt,
				});
				return removed === "applied" ? "applied" : "not_found";
			},
		}));
		await expect(lifecycleCase(deleting).run()).rejects.toThrow(
			"an applied move must place the resource at the destination tenant",
		);
	});

	test("rejects a move that carries the source's ordinary memberships to the destination", async () => {
		await expect(
			lifecycleCase(referenceFactory(moveStandIn({ carryMemberships: true }))).run(),
		).rejects.toThrow(
			"an applied move must not carry the source's ordinary memberships to the destination",
		);
	});

	test("rejects a move that does not advance the sharing revision past the source's", async () => {
		await expect(
			lifecycleCase(referenceFactory(moveStandIn({ advanceRevision: false }))).run(),
		).rejects.toThrow("an applied move must advance the sharing revision past the source's");
	});

	test("rejects a move reported as applied that leaves source-tenant access", async () => {
		const leaky = referenceFactory((memory) => ({
			...memory,
			async resourceMoved() {
				return "applied" as const;
			},
		}));
		await expect(lifecycleCase(leaky).run()).rejects.toThrow(
			"atomic move must remove source-tenant access: expected false, received true",
		);
	});
});

describe("the incarnation contract case deletes through whichever lifecycle path an adapter offers", () => {
	const incarnationCase = (factory: SharingAdapterContractFactory) => {
		const found = sharingAdapterContract(factory).find((contract) =>
			contract.name.startsWith("lists audit history of the resource's current incarnation"),
		);
		if (!found) throw new Error("incarnation contract case is missing");
		return found;
	};

	test("the reference adapter supports a standalone delete, so the case never skips it", async () => {
		const answers: string[] = [];
		await incarnationCase(
			referenceFactory((memory) => ({
				...memory,
				async resourceDeleted(input) {
					const answer = await memory.resourceDeleted(input);
					answers.push(answer);
					return answer;
				},
			})),
		).run();
		expect(answers).toEqual(["applied"]);
	});

	test("deletes through the lifecycle seam when the standalone delete is unsupported", async () => {
		let seamDeletes = 0;
		await incarnationCase(
			referenceFactory((memory) => ({
				...memory,
				async resourceDeleted() {
					return "unsupported" as const;
				},
				withLifecycleTransaction: <T>(operation: (transaction: undefined) => Promise<T>) =>
					operation(undefined),
				async resourceDeletedInTransaction(
					_transaction: undefined,
					input: {
						readonly tenantId: string;
						readonly resourceId: string;
						readonly actor: SharingAdapterContractSubject;
						readonly idempotencyKey: string;
						readonly occurredAt: Date;
						deleteResource(transaction: undefined): Promise<"applied">;
					},
				) {
					seamDeletes += 1;
					await input.deleteResource(undefined);
					return memory.resourceDeleted(input);
				},
			})),
		).run();
		expect(seamDeletes).toBe(1);
	});

	test("ends after the first incarnation when an adapter offers no delete at all", async () => {
		let listings = 0;
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const warnings = warn.mock.calls;
		// Twice: the second run must not warn again.
		for (let run = 0; run < 2; run += 1) {
			listings = 0;
			await incarnationCase(
				referenceFactory((memory) => ({
					...memory,
					async resourceDeleted() {
						return "unsupported" as const;
					},
					async listAuditEvents(input) {
						listings += 1;
						return memory.listAuditEvents(input);
					},
				})),
			).run();
		}
		warn.mockRestore();
		// The adapter cursor and the owner's sealed one were taken; nothing after the delete ran.
		expect(listings).toBe(2);
		expect(warnings).toHaveLength(1);
		expect(String(warnings[0]?.[0])).toContain(
			"lists audit history of the resource's current incarnation only",
		);
	});

	/**
	 * Lists the deleted incarnation's events too: all of them, or (`timeBound`) only those a
	 * time-based rule would keep, stamped at or after the deletion instant, as the round-one
	 * `occurred_at` bounds did.
	 */
	const leaking = (timeBound: boolean) =>
		referenceFactory((memory) => {
			const stale: SharingAuditEvent[] = [];
			return {
				...memory,
				async resourceDeleted(input) {
					const before = await memory.listAuditEvents({
						tenantId: input.tenantId,
						resourceId: input.resourceId,
						limit: 100,
					});
					stale.push(
						...(before?.events ?? []).filter(
							(event) => !timeBound || event.occurredAt >= input.occurredAt,
						),
					);
					return memory.resourceDeleted(input);
				},
				async listAuditEvents(input) {
					const page = await memory.listAuditEvents(input);
					return page && input.cursor === undefined && stale.length > 0
						? {
								events: [...page.events, ...stale].sort(
									(left, right) =>
										right.occurredAt.getTime() - left.occurredAt.getTime() ||
										(left.id < right.id ? 1 : -1),
								),
								exhausted: true,
							}
						: page;
				},
			};
		});

	test("rejects an adapter that lists an earlier incarnation's events", async () => {
		await expect(incarnationCase(leaking(false)).run()).rejects.toThrow(
			/the history must not list [a-z_.]+ from before the re-creation/,
		);
	});

	test("rejects an adapter that separates incarnations by time instead of by identifier", async () => {
		await expect(incarnationCase(leaking(true)).run()).rejects.toThrow(
			"the history must hold the re-created resource's grant and not the deleted one's",
		);
	});
});
