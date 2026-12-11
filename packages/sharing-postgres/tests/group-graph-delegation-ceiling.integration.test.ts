/**
 * ROLEBOOK-111: on a `groupGraph` adapter, the flat `changeRole`/`revokeMember` route must read the
 * target team's own membership row so the delegation ceiling runs, exactly as without the option.
 * Reading that row must never put the target team into the actor's own principal set. The adapter
 * attests the row it read on the snapshot's graph decision, and Sharing fails closed without it.
 * PGlite.
 */
import { describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	graphSnapshotDecision,
	isUnqualifiedGraphSnapshot,
	membershipReadTarget,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	asSerializablePostgresTransaction,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresResourceDescriptor,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction,
	};
}

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const transaction: ParameterizedSqlExecutor["transaction"] = async <T>(
		_options: PostgresTransactionOptions,
		operation: (executor: SerializablePostgresTransaction) => Promise<T>,
	) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			const nested: ParameterizedSqlExecutor["transaction"] = async () => {
				throw new Error("nested");
			};
			return operation(asSerializablePostgresTransaction(queryExecutor(current, nested)));
		});
	return queryExecutor(database, transaction);
}

const tenant = "t-ceiling";
const owner: ResourceRef = { type: "user", id: "owner" };
const manager: ResourceRef = { type: "user", id: "manager" };
const contractors: ResourceRef = { type: "team", id: "contractors" };
const writers: ResourceRef = { type: "team", id: "writers" };
const readers: ResourceRef = { type: "team", id: "readers" };
const crew: ResourceRef = { type: "team", id: "crew" };
const document = { type: "document", id: "doc-1" } as const;
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const policy = definePolicy({
	resources: { document: { actions: ["read", "write", "export", "manage"] } },
	roles: {
		document_owner: {
			scope: "document",
			rules: [
				{ effect: "allow" as const, permission: "document:read" },
				{ effect: "allow" as const, permission: "document:write" },
				{ effect: "allow" as const, permission: "document:export" },
				{ effect: "allow" as const, permission: "document:manage" },
			],
		},
		document_manager: {
			scope: "document",
			rules: [
				{ effect: "allow" as const, permission: "document:read" },
				{ effect: "allow" as const, permission: "document:manage" },
			],
		},
		document_contractor: {
			scope: "document",
			rules: [
				{ effect: "allow" as const, permission: "document:read" },
				{ effect: "deny" as const, permission: "document:export" },
			],
		},
		document_writer: {
			scope: "document",
			rules: [
				{ effect: "allow" as const, permission: "document:read" },
				{ effect: "allow" as const, permission: "document:write" },
			],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow" as const, permission: "document:read" }],
		},
	},
});

const descriptor = {
	resourceType: "document",
	table: ["public", "document"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	hierarchyControl: { schema: "public", prefix: "rolebook_control" },
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "document", id: String(row.id) }, []),
} as const satisfies PostgresResourceDescriptor;

/** Directory membership: the manager is in `crew` only, never in the teams it tries to manage. */
const directTeams: Readonly<Record<string, readonly ResourceRef[]>> = {
	manager: [crew],
};

async function openDatabase(): Promise<PGlite> {
	const database = new PGlite();
	await database.exec(`CREATE TABLE public.document (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	await database.query(
		`INSERT INTO public.document (workspace_id, id, version) VALUES ($1, 'doc-1', 'v1')`,
		[tenant],
	);
	for (const migration of createResourceSharingMigrations(descriptor))
		await database.exec(migration.sql);
	return database;
}

function principal(
	subject: ResourceRef,
	staleGroups: readonly ResourceRef[] = [],
): TenantPrincipal {
	return Object.freeze({
		eligible: true,
		subject,
		tenantScope: Object.freeze({ type: "workspace", id: tenant }),
		assignments: Object.freeze([]),
		...(staleGroups.length > 0 ? { groups: Object.freeze([...staleGroups]) } : {}),
		...(subject.type === "team" ? { group: true } : {}),
	});
}

async function setup(options: {
	readonly groupGraph: boolean;
	/** Team hints the identity adapter reports for the manager, superseded by the directory. */
	readonly managerHints?: readonly ResourceRef[];
	/** Additional per-subject team hints for identity resolution. */
	readonly hintsBySubject?: Readonly<Record<string, readonly ResourceRef[]>>;
	/** Override the directory teams returned for the manager. */
	readonly managerTeams?: readonly ResourceRef[];
	/** Additional per-subject directory teams. */
	readonly teamsBySubject?: Readonly<Record<string, readonly ResourceRef[]>>;
	/**
	 * `forward`: copies every read input, dropping Sharing's read mark.
	 * `copy-all`: copies both the read input and the returned snapshot, dropping WeakMap evidence.
	 * `record`: passes the same input object through and keeps it in `inputs`.
	 */
	readonly wrap?: "forward" | "copy-all" | "record";
}) {
	const database = await openDatabase();
	const executor = pgliteExecutor(database);
	const inputs: ReadInput[] = [];
	/** Every directory lookup, as `subject@lock`. */
	const directoryReads: string[] = [];
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		lockEligibleSubjects: async () => true,
		revalidateAuthorizationFacts: async () => true,
		...(options.groupGraph
			? {
					groupGraph: {
						teamType: "team",
						identityStability: "registry_incarnation" as const,
						directory: {
							async readDirectTeams(input: {
								readonly subject: ResourceRef;
								readonly lock?: string;
							}) {
								directoryReads.push(`${input.subject.id}@${input.lock ?? "unset"}`);
								if (options.teamsBySubject?.[input.subject.id] !== undefined)
									return options.teamsBySubject[input.subject.id] ?? [];
								if (input.subject.id === manager.id && options.managerTeams !== undefined)
									return options.managerTeams;
								return directTeams[input.subject.id] ?? [];
							},
							async readEndpoint() {
								return { present: true as const, incarnation: "1" };
							},
						},
					},
				}
			: {}),
	});
	let wrapActive = false;
	const served =
		options.wrap === "forward"
			? {
					...adapter,
					readAccess: (input: ReadInput) => adapter.readAccess(wrapActive ? { ...input } : input),
				}
			: options.wrap === "copy-all"
				? {
						...adapter,
						readAccess: async (input: ReadInput) => {
							const state = await adapter.readAccess(wrapActive ? { ...input } : input);
							return wrapActive && state ? { ...state } : state;
						},
					}
				: options.wrap === "record"
					? {
							...adapter,
							readAccess: (input: ReadInput) => {
								inputs.push(input);
								return adapter.readAccess(input);
							},
						}
					: adapter;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				document: {
					adapter: served,
					allowLeave: true,
					ownershipRole: "document_owner",
					memberRoles: {
						manager: "document_manager",
						contractor: "document_contractor",
						writer: "document_writer",
						viewer: "document_viewer",
					},
					actions: {
						read: "document:read",
						write: "document:write",
						export: "document:export",
					},
					management: {
						members: "document:manage",
						invitations: "document:manage",
						ownership: "document:manage",
					},
				},
			},
		}),
		identity: {
			async resolvePrincipal(input: { readonly subject: ResourceRef }) {
				return principal(
					input.subject,
					options.hintsBySubject?.[input.subject.id] ??
						(input.subject.id === manager.id ? (options.managerHints ?? []) : []),
				);
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(invitationKey),
	});
	expect(
		await adapter.initializeResource({
			tenantId: tenant,
			resourceId: document.id,
			owner,
			actor: owner,
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		}),
	).toBe("applied");
	const as = (actor: ResourceRef) => sharing.forTenant({ tenantId: tenant, actor });
	for (const [subject, role] of [
		[manager, "manager"],
		[contractors, "contractor"],
		[writers, "writer"],
		[readers, "viewer"],
		[crew, "viewer"],
	] as const) {
		expect(
			await as(owner).execute({
				kind: "grantRole",
				resource: document,
				subject,
				role,
				idempotencyKey: `grant-${subject.id}`,
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	}
	const memberRole = async (subject: ResourceRef) =>
		(
			await executor.query<{ role: string }>(
				`SELECT role FROM public.document_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
				[tenant, document.id, subject.type, subject.id],
			)
		).rows[0]?.role;
	wrapActive = true;
	return {
		database,
		adapter,
		as,
		memberRole,
		inputs,
		directoryReads,
		withWrap: async <T>(enabled: boolean, run: () => Promise<T>): Promise<T> => {
			const previous = wrapActive;
			wrapActive = enabled;
			try {
				return await run();
			} finally {
				wrapActive = previous;
			}
		},
	};
}

type ReadInput = Parameters<ReturnType<typeof createPostgresSharingAdapter>["readAccess"]>[0];

const unavailable = { code: "HIERARCHY_UNAVAILABLE", reason: "lineage_invalid" } as const;
const ids = (
	state: { readonly memberships: readonly { readonly subject: ResourceRef }[] } | undefined,
) => state?.memberships.map((member) => member.subject.id).sort();

const variants = [
	{ name: "without groupGraph", groupGraph: false },
	{ name: "with groupGraph", groupGraph: true },
	{ name: "with groupGraph and stale team hints", groupGraph: true, hints: true },
] as const;

test("leave removes only the actor's direct grant and preserves access through the team", async () => {
	const { database, as, memberRole } = await setup({ groupGraph: true });
	try {
		const command = { kind: "leave", resource: document, idempotencyKey: "leave" } as const;
		const result = await as(manager).execute(command);
		if (!result.ok) throw new Error(result.code);
		expect(result.code).toBe("APPLIED");
		expect(await memberRole(manager)).toBeUndefined();
		expect(await memberRole(crew)).toBe("viewer");
		expect(await as(manager).authorize({ resource: document, action: "read" })).toMatchObject({
			allowed: true,
		});
		expect(await as(manager).execute(command)).toEqual({ ...result, code: "ALREADY_APPLIED" });
		expect(await as(manager).execute({ ...command, idempotencyKey: "team-only" })).toMatchObject({
			code: "NOT_FOUND_OR_DENIED",
		});
		const history = await as(owner).auditHistory({ resource: document, limit: 10 });
		if (!history.ok) throw new Error(history.code);
		expect(history.page.events.filter((event) => event.action === "member.left")).toMatchObject([
			{ actor: manager, subject: manager },
		]);
	} finally {
		await database.close();
	}
});

describe("group graph delegation ceiling (ROLEBOOK-111)", () => {
	for (const variant of variants) {
		const managerHints = "hints" in variant ? [contractors, writers] : [];
		test(`${variant.name}: a manager outside the team cannot revoke a deny or higher role`, async () => {
			const { database, as, memberRole } = await setup({
				groupGraph: variant.groupGraph,
				managerHints,
			});
			try {
				for (const team of [contractors, writers]) {
					expect(
						await as(manager).execute({
							kind: "revokeMember",
							resource: document,
							subject: team,
							idempotencyKey: `revoke-${team.id}`,
						}),
					).toMatchObject({ ok: false, code: "FORBIDDEN" });
				}
				expect(await memberRole(contractors)).toBe("contractor");
				expect(await memberRole(writers)).toBe("writer");
			} finally {
				await database.close();
			}
		});

		test(`${variant.name}: a manager outside the team cannot replace a deny or higher role`, async () => {
			const { database, as, memberRole } = await setup({
				groupGraph: variant.groupGraph,
				managerHints,
			});
			try {
				for (const team of [contractors, writers]) {
					expect(
						await as(manager).execute({
							kind: "changeRole",
							resource: document,
							subject: team,
							role: "viewer",
							idempotencyKey: `change-${team.id}`,
						}),
					).toMatchObject({ ok: false, code: "FORBIDDEN" });
				}
				expect(await memberRole(contractors)).toBe("contractor");
				expect(await memberRole(writers)).toBe("writer");
			} finally {
				await database.close();
			}
		});

		test(`${variant.name}: a team's role within the manager's ceiling still changes and revokes`, async () => {
			const { database, as, memberRole } = await setup({
				groupGraph: variant.groupGraph,
				managerHints,
			});
			try {
				expect(
					await as(manager).execute({
						kind: "changeRole",
						resource: document,
						subject: readers,
						role: "manager",
						idempotencyKey: "change-readers",
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
				expect(await memberRole(readers)).toBe("manager");
				expect(
					await as(manager).execute({
						kind: "revokeMember",
						resource: document,
						subject: readers,
						idempotencyKey: "revoke-readers",
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
				expect(await memberRole(readers)).toBeUndefined();
				// The owner's recovery is unaffected.
				expect(
					await as(owner).execute({
						kind: "revokeMember",
						resource: document,
						subject: contractors,
						idempotencyKey: "owner-revoke-contractors",
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
				expect(await memberRole(contractors)).toBeUndefined();
			} finally {
				await database.close();
			}
		});
	}

	test("flat writers fence a manager supporting a grant at its exact deadline", async () => {
		const { database, as } = await setup({ groupGraph: false });
		try {
			const end = new Date(Date.now() + 3600000);
			expect(
				await as(owner).execute({
					kind: "changeRole",
					resource: document,
					subject: manager,
					role: "manager",
					expiresAt: end,
					idempotencyKey: "bound-manager",
				}),
			).toMatchObject({ code: "APPLIED" });
			const change = {
				kind: "changeRole",
				resource: document,
				subject: readers,
				role: "manager",
			} as const;
			expect(await as(manager).execute({ ...change, idempotencyKey: "too-long" })).toMatchObject({
				code: "FORBIDDEN",
			});
			expect(
				await as(manager).execute({ ...change, expiresAt: end, idempotencyKey: "bounded" }),
			).toMatchObject({ code: "APPLIED" });
		} finally {
			await database.close();
		}
	});
	test("with groupGraph: the read target never joins the manager's own principals", async () => {
		const { database, adapter, as, memberRole } = await setup({ groupGraph: true });
		try {
			// The manager holds no `document:write` of its own; the writers team does.
			const manage = as(manager);
			expect(await manage.authorize({ resource: document, action: "write" })).toMatchObject({
				allowed: false,
			});
			expect(await manage.authorize({ resource: document, action: "export" })).toMatchObject({
				allowed: false,
			});
			// Its own team (directory lineage) still counts: revoking crew's allow-only role is the
			// documented un-share from one's own group, and changing it is self-promotion.
			expect(
				await manage.execute({
					kind: "changeRole",
					resource: document,
					subject: crew,
					role: "viewer",
					idempotencyKey: "change-crew",
				}),
			).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
			// A grant to the writers team's role is still above the manager's ceiling.
			expect(
				await manage.execute({
					kind: "grantRole",
					resource: document,
					subject: { type: "user", id: "newcomer" },
					role: "writer",
					idempotencyKey: "grant-newcomer",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(
				await manage.execute({
					kind: "revokeMember",
					resource: document,
					subject: crew,
					idempotencyKey: "revoke-crew",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await memberRole(crew)).toBeUndefined();
			// A projected adapter read selects only the subject and its directory lineage: a requested
			// team the directory does not report is a superseded hint, not a membership source.
			const projected = await adapter.readAccess({
				tenantId: tenant,
				resourceId: document.id,
				requiredEligibleSubjects: [manager],
				requestingPrincipals: [manager, writers],
			});
			expect(projected?.memberships.map((member) => member.subject.id).sort()).toEqual(["manager"]);
		} finally {
			await database.close();
		}
	});
	test("with groupGraph: a marked read selects the target's row without making it a group", async () => {
		const { database, adapter, as, inputs } = await setup({ groupGraph: true, wrap: "record" });
		try {
			expect(
				await as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: contractors,
					idempotencyKey: "revoke-contractors",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			const input = inputs.find((read) => {
				const target = membershipReadTarget(read);
				return typeof target === "object" && target.id === contractors.id;
			});
			if (!input) throw new Error("expected Sharing's marked revoke read");
			const state = await adapter.readAccess(input);
			// The target team's own row is read, next to the manager and its directory lineage...
			expect(ids(state)).toEqual(["contractors", "crew", "manager"]);
			// ...yet it is not one of the manager's groups, and the read attests it was inspected.
			expect(graphSnapshotDecision(state as object)?.groups).toEqual([crew]);
			expect(graphSnapshotDecision(state as object)?.inspected).toEqual(contractors);
			// A copied input loses the mark: the row is not read, and nothing attests it.
			const copied = await adapter.readAccess({ ...input });
			expect(ids(copied)).toEqual(["crew", "manager"]);
			expect(graphSnapshotDecision(copied as object)).not.toHaveProperty("inspected");
		} finally {
			await database.close();
		}
	});

	test("with groupGraph: a forwarding adapter that copies the read input fails closed", async () => {
		const { database, as, memberRole } = await setup({ groupGraph: true, wrap: "forward" });
		try {
			for (const actor of [manager, owner]) {
				for (const team of [contractors, writers, readers]) {
					await expect(
						as(actor).execute({
							kind: "revokeMember",
							resource: document,
							subject: team,
							idempotencyKey: `revoke-${actor.id}-${team.id}`,
						}),
					).rejects.toMatchObject(unavailable);
					await expect(
						as(actor).execute({
							kind: "changeRole",
							resource: document,
							subject: team,
							role: "viewer",
							idempotencyKey: `change-${actor.id}-${team.id}`,
						}),
					).rejects.toMatchObject(unavailable);
				}
			}
			expect(await memberRole(contractors)).toBe("contractor");
			expect(await memberRole(writers)).toBe("writer");
			expect(await memberRole(readers)).toBe("viewer");
		} finally {
			await database.close();
		}
		// Without groupGraph the same wrapper has no graph decision: the requested member is read as
		// given and the ceiling decides exactly as before.
		const flat = await setup({ groupGraph: false, wrap: "forward" });
		try {
			expect(
				await flat.as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: contractors,
					idempotencyKey: "flat-revoke-contractors",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(
				await flat.as(manager).execute({
					kind: "changeRole",
					resource: document,
					subject: readers,
					role: "manager",
					idempotencyKey: "flat-change-readers",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await flat.memberRole(contractors)).toBe("contractor");
			expect(await flat.memberRole(readers)).toBe("manager");
		} finally {
			await flat.database.close();
		}
	});

	test("with groupGraph: a 64-group actor's unprojected write read still qualifies the actor", async () => {
		// 64 stale team hints (the adapter maximum) plus a distinct target exceed the projection
		// bound, so Sharing reads every membership unprojected. The `writers` hint would give the
		// manager `document:write`, enough to cover the `writer` role it tries to take away.
		const managerHints = [
			writers,
			contractors,
			...Array.from({ length: 62 }, (_, index) => ({ type: "team", id: `hint-${index}` })),
		];
		const editors: ResourceRef = { type: "team", id: "editors" };
		const { database, adapter, as, memberRole, inputs, directoryReads } = await setup({
			groupGraph: true,
			managerHints,
			wrap: "record",
		});
		try {
			expect(
				await as(owner).execute({
					kind: "grantRole",
					resource: document,
					subject: editors,
					role: "writer",
					idempotencyKey: "grant-editors",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			inputs.length = 0;
			directoryReads.length = 0;
			// Directory qualification still runs: the stale hints are not the manager's groups, so the
			// delegation ceiling refuses before any write.
			expect(
				await as(manager).execute({
					kind: "changeRole",
					resource: document,
					subject: editors,
					role: "viewer",
					idempotencyKey: "change-editors",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(
				await as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: editors,
					idempotencyKey: "revoke-editors",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(await memberRole(editors)).toBe("writer");
			// Both refused reads resolved the manager from the directory (no write fence ran).
			expect(directoryReads).toEqual(["manager@none", "manager@none"]);
			// A legitimate change passes the write fence (no `lineage_invalid`).
			expect(
				await as(manager).execute({
					kind: "changeRole",
					resource: document,
					subject: readers,
					role: "manager",
					idempotencyKey: "change-readers",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await memberRole(readers)).toBe("manager");
			expect(
				await as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: readers,
					idempotencyKey: "revoke-readers",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await memberRole(readers)).toBeUndefined();
			// Each of those reads was left unprojected and marked so the adapter qualifies the actor.
			const writeReads = inputs.filter((input) => input.requestingPrincipals === undefined);
			expect(writeReads.map((input) => membershipReadTarget(input))).toEqual([
				"all",
				"all",
				"all",
				"all",
			]);
			const state = await adapter.readAccess(writeReads[0] as ReadInput);
			expect(ids(state)).toEqual(["contractors", "crew", "editors", "manager", "writers"]);
			expect(graphSnapshotDecision(state as object)?.groups).toEqual([crew]);
			expect(graphSnapshotDecision(state as object)?.inspected).toBe("all");
			// An ordinary unprojected read (no mark) still invents no actor.
			const plain = await adapter.readAccess({
				tenantId: tenant,
				resourceId: document.id,
				requiredEligibleSubjects: [manager],
			});
			expect(ids(plain)).toEqual(["contractors", "crew", "editors", "manager", "writers"]);
			expect(graphSnapshotDecision(plain as object)).toBeUndefined();
			expect(isUnqualifiedGraphSnapshot(plain as object)).toBe(true);
		} finally {
			await database.close();
		}
	});

	test("with groupGraph: a forwarding adapter fails closed on a 64-group actor's unprojected write before planning", async () => {
		const managerHints = [
			writers,
			contractors,
			...Array.from({ length: 62 }, (_, index) => ({ type: "team", id: `hint-${index}` })),
		];
		const { database, as, memberRole } = await setup({
			groupGraph: true,
			managerHints,
			wrap: "forward",
		});
		try {
			// Even with a stale `expectedSharingRevision`, failing closed precedes planning and the
			// revision check (`SHARING_REVISION_CHANGED` must not leak stale-hint authorization).
			await expect(
				as(manager).execute({
					kind: "changeRole",
					resource: document,
					subject: writers,
					role: "viewer",
					expectedSharingRevision: "stale-rev",
					idempotencyKey: "forward-64-change-writers",
				}),
			).rejects.toMatchObject(unavailable);
			await expect(
				as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: contractors,
					idempotencyKey: "forward-64-revoke-contractors",
				}),
			).rejects.toMatchObject(unavailable);
			await expect(
				as(manager).execute({
					kind: "changeRole",
					resource: document,
					subject: readers,
					role: "manager",
					idempotencyKey: "forward-64-change-readers",
				}),
			).rejects.toMatchObject(unavailable);
			expect(await memberRole(writers)).toBe("writer");
			expect(await memberRole(contractors)).toBe("contractor");
			expect(await memberRole(readers)).toBe("viewer");
		} finally {
			await database.close();
		}
	});

	test("with groupGraph: an actor with 64 effective directory groups can change or revoke a distinct member", async () => {
		// Few identity hints (0), 64 effective directory groups: the flat projection fits, so the
		// adapter expands the 64 groups and selects the distinct target without tripping principal_cap.
		const managerTeams = [
			crew,
			...Array.from({ length: 63 }, (_, index) => ({
				type: "team",
				id: `dir-${String(index).padStart(2, "0")}`,
			})),
		];
		const { database, as, memberRole } = await setup({
			groupGraph: true,
			managerTeams,
		});
		try {
			expect(
				await as(manager).execute({
					kind: "changeRole",
					resource: document,
					subject: writers,
					role: "viewer",
					idempotencyKey: "dir64-change-writers",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(
				await as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: contractors,
					idempotencyKey: "dir64-revoke-contractors",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(
				await as(manager).execute({
					kind: "changeRole",
					resource: document,
					subject: readers,
					role: "manager",
					idempotencyKey: "dir64-change-readers",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await memberRole(readers)).toBe("manager");
			expect(
				await as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: readers,
					idempotencyKey: "dir64-revoke-readers",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await memberRole(readers)).toBeUndefined();
		} finally {
			await database.close();
		}
	});

	test("with groupGraph: flat describeAccess qualifies the actor and rejects stale team hints", async () => {
		const outsider: ResourceRef = { type: "user", id: "outsider" };
		const teamManager: ResourceRef = { type: "user", id: "team-manager" };
		const admins: ResourceRef = { type: "team", id: "admins" };
		const { database, as } = await setup({
			groupGraph: true,
			hintsBySubject: { [outsider.id]: [admins] },
			teamsBySubject: { [teamManager.id]: [admins] },
		});
		try {
			expect(
				await as(owner).execute({
					kind: "grantRole",
					resource: document,
					subject: admins,
					role: "manager",
					idempotencyKey: "grant-admins",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			// Stale hint `admins` holds `document:manage` (`management.inspect`), but the directory
			// reports no teams for `outsider`: flat `describeAccess` must not disclose memberships.
			expect(await as(outsider).describeAccess({ resource: document })).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			expect(await as(outsider).auditHistory({ resource: document, limit: 10 })).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			// A user with zero hints whose directory lineage holds `document:manage` describes cleanly.
			expect(await as(teamManager).describeAccess({ resource: document })).toMatchObject({
				ok: true,
				code: "DESCRIBED",
			});
			expect(await as(teamManager).auditHistory({ resource: document, limit: 10 })).toMatchObject({
				ok: true,
				code: "LISTED",
			});
		} finally {
			await database.close();
		}
		// A forwarding wrapper that drops the `"all"` read mark fails flat `describeAccess` closed.
		const forwarded = await setup({
			groupGraph: true,
			hintsBySubject: { [outsider.id]: [admins] },
			teamsBySubject: { [teamManager.id]: [admins] },
			wrap: "forward",
		});
		try {
			await expect(
				forwarded.as(outsider).describeAccess({ resource: document }),
			).rejects.toMatchObject(unavailable);
			await expect(
				forwarded.as(teamManager).describeAccess({ resource: document }),
			).rejects.toMatchObject(unavailable);
		} finally {
			await forwarded.database.close();
		}
		// Even a wrapper that shallow-copies BOTH the read input AND the returned snapshot (dropping
		// every WeakMap attachment) fails closed rather than disclosing memberships via stale hints.
		const copied = await setup({
			groupGraph: true,
			hintsBySubject: { [outsider.id]: [admins] },
			teamsBySubject: { [teamManager.id]: [admins] },
			wrap: "copy-all",
		});
		try {
			expect(
				await copied.withWrap(false, () =>
					copied.as(owner).execute({
						kind: "grantRole",
						resource: document,
						subject: admins,
						role: "manager",
						idempotencyKey: "grant-admins-copied",
					}),
				),
			).toMatchObject({ ok: true, code: "APPLIED" });
			await expect(
				copied.as(outsider).describeAccess({ resource: document }),
			).rejects.toMatchObject(unavailable);
			await expect(
				copied.as(teamManager).describeAccess({ resource: document }),
			).rejects.toMatchObject(unavailable);
			await expect(
				copied.as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: contractors,
					idempotencyKey: "copied-revoke-contractors",
				}),
			).rejects.toMatchObject(unavailable);
			await expect(
				copied.as(owner).execute({
					kind: "grantRole",
					resource: document,
					subject: { type: "user", id: "new-user" },
					role: "viewer",
					idempotencyKey: "copied-grant-new-user",
				}),
			).rejects.toMatchObject(unavailable);
			expect(await copied.memberRole(contractors)).toBe("contractor");
		} finally {
			await copied.database.close();
		}
	});

	test("with groupGraph: 64 directory teams plus a non-team group hits principal_cap even when targeting that non-team group or unprojected", async () => {
		const ops: ResourceRef = { type: "org", id: "ops" };
		const managerTeams = [
			crew,
			...Array.from({ length: 63 }, (_, index) => ({
				type: "team",
				id: `cap-${String(index).padStart(2, "0")}`,
			})),
		];
		const cap = { code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" } as const;
		// Projected read: actor has 1 non-team group `ops` + 64 directory teams, and targets `ops`.
		const projected = await setup({
			groupGraph: true,
			managerHints: [ops],
			managerTeams,
		});
		try {
			await expect(
				projected.as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: ops,
					idempotencyKey: "cap-revoke-ops",
				}),
			).rejects.toMatchObject(cap);
		} finally {
			await projected.database.close();
		}
		// Unprojected read: 63 stale team hints + `ops` (64 total) plus distinct target -> unprojected
		// `"all"` read, then 64 directory teams + `ops` = 65 effective groups -> principal_cap.
		const unprojected = await setup({
			groupGraph: true,
			managerHints: [
				ops,
				...Array.from({ length: 63 }, (_, index) => ({ type: "team", id: `stale-${index}` })),
			],
			managerTeams,
		});
		try {
			await expect(
				unprojected.as(manager).execute({
					kind: "revokeMember",
					resource: document,
					subject: readers,
					idempotencyKey: "cap-unprojected-revoke-readers",
				}),
			).rejects.toMatchObject(cap);
			expect(await unprojected.memberRole(readers)).toBe("viewer");
		} finally {
			await unprojected.database.close();
		}
	});
});
