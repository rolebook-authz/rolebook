import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { mutationTransactionPort } from "@rolebook/sharing/internal/transaction-runtime";
import {
	applyResourceSharingMigrations,
	createSqliteEmailInvitationRecipientFence,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	withImmediateTransaction,
	type SqliteSharingAdapter,
} from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	bunExecutor,
	ContractClock,
	memoryDatabase,
	resource,
} from "./support.js";

/**
 * The missing verified-email fence diagnosis: a fresh email issue without
 * `lockInvitationRecipient` logs once per adapter instance (its own latch, independent of the
 * missing-fact-fence warning), while every mutation result stays exactly as before.
 */

const tenantId = "tenant_a";
const owner: ResourceRef = { type: "user", id: "owner" };
const invitee: ResourceRef = { type: "user", id: "invitee" };
const viewer: ResourceRef = { type: "user", id: "viewer" };
const project = { type: "project", id: "project_1" } as const;
const EMAILS: Readonly<Record<string, string>> = {
	owner: "owner@example.test",
	invitee: "invitee@example.test",
	viewer: "viewer@example.test",
};

const policy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

/** Identity over the test subjects; `facts` adds one mapped fact to the owner's principal. */
function identity(facts: { current: boolean }): TenantIdentityAdapter {
	return {
		async resolvePrincipal(input): Promise<TenantPrincipal> {
			return Object.freeze({
				eligible: input.tenantId === tenantId && Object.hasOwn(EMAILS, input.subject.id),
				subject: input.subject,
				tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
				assignments: Object.freeze([]),
				attributes: { email: EMAILS[input.subject.id] },
				...(facts.current && input.subject.id === "owner"
					? {
							authorizationFacts: Object.freeze([
								Object.freeze({
									type: "workspace-role",
									tenantId: input.tenantId,
									subject: input.subject,
									values: Object.freeze({}),
								}),
							]),
						}
					: {}),
			});
		},
		async matchesInvitationRecipient(input) {
			return input.recipient.type === "subject"
				? input.recipient.subject.id === input.principal.subject.id
				: input.principal.attributes?.email === input.recipient.email;
		},
	};
}

async function setup(options: { readonly emailFence?: boolean } = {}) {
	const database = memoryDatabase();
	const executor = bunExecutor(database);
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await executor.query(
		"CREATE TABLE app_user (id TEXT NOT NULL, email TEXT NOT NULL, email_verified INTEGER NOT NULL)",
	);
	await applyResourceSharingMigrations(executor, resource);
	for (const [id, email] of Object.entries(EMAILS)) {
		await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
			tenantId,
			id,
		]);
		await executor.query("INSERT INTO app_user (id, email, email_verified) VALUES (?, ?, 1)", [
			id,
			email,
		]);
	}
	const clock = new ContractClock();
	const membershipFence = createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const adapter: SqliteSharingAdapter = createSqliteSharingAdapter({
		clock,
		executor,
		resource,
		lockEligibleSubjects: membershipFence,
		readEligibleSubjects: async (input) => ({
			eligible: (await membershipFence(input)) === true,
			expiryDependencies: [],
		}),
		...(options.emailFence
			? {
					lockInvitationRecipient: createSqliteEmailInvitationRecipientFence({
						membershipTable: "member",
						membershipTenantColumn: "organization_id",
						membershipSubjectIdColumn: "user_id",
						userTable: "app_user",
						userIdColumn: "id",
						userEmailColumn: "email",
						userEmailVerifiedColumn: "email_verified",
					}),
				}
			: {}),
	});
	await withImmediateTransaction(executor, async (transaction) => {
		await transaction.query(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
			[tenantId, project.id, "v1", "private"],
		);
		const initialized = await adapter.initializeResourceInTransaction(transaction, {
			tenantId,
			resourceId: project.id,
			owner,
			actor: owner,
			occurredAt: clock.now(),
		});
		if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
	});
	const facts = { current: false };
	let ids = 0;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: {
						read: "project:read",
						manage_members: "project:manage_members",
						manage_invitations: "project:manage_invitations",
						transfer_ownership: "project:transfer_ownership",
					},
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter: adapter as SharingAdapter,
				},
			},
		}),
		identity: identity(facts),
		invitationTokens: createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		),
		clock,
		ids: { next: () => `diagnosis-${++ids}` },
	});
	return { adapter, clock, facts, sharing };
}

function captureWarnings(): { warnings: string[]; restore: () => void } {
	const warnings: string[] = [];
	const original = console.warn;
	console.warn = (message: unknown) => {
		warnings.push(String(message));
	};
	return {
		warnings,
		restore: () => {
			console.warn = original;
		},
	};
}

const expiry = new Date("2025-01-02T00:00:00.000Z");
const emailIssue = (key: string) => ({
	kind: "issueInvitation" as const,
	resource: project,
	recipient: { type: "email" as const, email: "invitee@example.test" },
	role: "viewer" as const,
	expiresAt: expiry,
	idempotencyKey: key,
});

describe("missing verified-email fence diagnosis (SQLite)", () => {
	test("a hooked email issue warns only after a successful commit", async () => {
		const { sharing } = await setup();
		const port = mutationTransactionPort(sharing.forTenant({ tenantId, actor: owner }));
		if (!port) throw new Error("expected transaction port");
		const command = emailIssue("hooked-email");
		const captured = captureWarnings();
		const hooks = {
			deadline: { remainingMs: () => 10000 },
			enter: async () => {},
			beforeCommit: async () => {},
		};
		try {
			await expect(
				port.execute(command, {
					...hooks,
					beforeCommit: async () => {
						throw new Error("rollback");
					},
				}),
			).rejects.toThrow("rollback");
			expect(captured.warnings).toEqual([]);
			expect(await port.execute(command, hooks)).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await port.execute(command, hooks)).toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
			expect(captured.warnings).toHaveLength(1);
		} finally {
			captured.restore();
		}
	});

	test("a failing diagnostic sink preserves the committed invitation and its token", async () => {
		const { sharing } = await setup();
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		const previousWarn = console.warn;
		console.warn = () => {
			throw new Error("unavailable test logger");
		};
		try {
			const issued = await tenant.execute(emailIssue("throwing-diagnostic"));
			expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
			if (!issued.ok || !issued.invitation) throw new Error("expected an invitation");
			expect(issued.invitation.token.length).toBeGreaterThan(0);
			await expect(tenant.execute(emailIssue("throwing-diagnostic"))).resolves.toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
		} finally {
			console.warn = previousWarn;
		}
	});

	test("warns once on the first fresh email issue, never for subject issues or replays", async () => {
		const { sharing } = await setup();
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		const captured = captureWarnings();
		try {
			// A subject-ID invitation earns no diagnostic.
			await expect(
				tenant.execute({
					kind: "issueInvitation",
					resource: project,
					recipient: { type: "subject", subject: invitee },
					role: "viewer",
					expiresAt: expiry,
					idempotencyKey: "subject-issue",
				}),
			).resolves.toMatchObject({ ok: true, code: "APPLIED" });
			expect(captured.warnings).toEqual([]);
			const issued = await tenant.execute(emailIssue("email-issue"));
			expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
			expect(captured.warnings).toHaveLength(1);
			const message = captured.warnings[0] as string;
			expect(message).toContain("SQLite sharing adapter");
			expect(message).toContain("lockInvitationRecipient is not configured");
			expect(message).toContain('requireCapabilities: ["emailInvitations"]');
			// No identifiers, addresses, tokens or command data.
			expect(message).not.toContain("invitee@example.test");
			expect(message).not.toContain("tenant_a");
			expect(message).not.toContain("project_1");
			if (issued.ok && issued.invitation) {
				expect(message).not.toContain(issued.invitation.id);
				expect(message).not.toContain(issued.invitation.token);
			}
			// Repeated issues and the replayed key stay silent; results are unchanged.
			await expect(tenant.execute(emailIssue("email-issue-2"))).resolves.toMatchObject({
				ok: true,
				code: "APPLIED",
			});
			await expect(tenant.execute(emailIssue("email-issue"))).resolves.toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
			expect(captured.warnings).toHaveLength(1);
		} finally {
			captured.restore();
		}
	});

	test("a configured fence stays silent and a matching recipient can accept", async () => {
		const { sharing } = await setup({ emailFence: true });
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		const captured = captureWarnings();
		try {
			const issued = await tenant.execute(emailIssue("configured-issue"));
			expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
			expect(captured.warnings).toEqual([]);
			if (!issued.ok || !issued.invitation) throw new Error("the issue must apply");
			const accepted = await sharing.forTenant({ tenantId, actor: invitee }).execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "configured-accept",
			});
			expect(accepted).toMatchObject({ ok: true, code: "APPLIED" });
			const decision = await sharing
				.forTenant({ tenantId, actor: invitee })
				.authorize({ resource: project, action: "read" });
			expect(decision.allowed).toBe(true);
		} finally {
			captured.restore();
		}
	});

	test("without the fence, acceptance keeps failing exactly as before", async () => {
		const { sharing } = await setup();
		const captured = captureWarnings();
		try {
			const issued = await sharing
				.forTenant({ tenantId, actor: owner })
				.execute(emailIssue("unfenced-issue"));
			if (!issued.ok || !issued.invitation) throw new Error("the issue must apply");
			const accepted = await sharing.forTenant({ tenantId, actor: invitee }).execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "unfenced-accept",
			});
			expect(accepted).toMatchObject({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
		} finally {
			captured.restore();
		}
	});

	test("both diagnostics latch independently, in either order", async () => {
		for (const factsFirst of [true, false]) {
			const { sharing, facts } = await setup();
			const tenant = sharing.forTenant({ tenantId, actor: owner });
			const captured = captureWarnings();
			try {
				const email = () => tenant.execute(emailIssue(`order-email-${factsFirst}`));
				const factGrant = async () => {
					facts.current = true;
					try {
						return await tenant.execute({
							kind: "grantRole",
							resource: project,
							subject: viewer,
							role: "viewer",
							idempotencyKey: `order-grant-${factsFirst}`,
						});
					} finally {
						facts.current = false;
					}
				};
				if (factsFirst) {
					await factGrant();
					await email();
				} else {
					await email();
					await factGrant();
				}
				// One more of each: neither latch re-fires.
				await email();
				await factGrant();
			} finally {
				captured.restore();
			}
			expect(captured.warnings).toHaveLength(2);
			const factWarning = captured.warnings.findIndex((entry) =>
				entry.includes("revalidateAuthorizationFacts is not configured"),
			);
			const emailWarning = captured.warnings.findIndex((entry) =>
				entry.includes("lockInvitationRecipient is not configured"),
			);
			expect(factWarning).toBeGreaterThanOrEqual(0);
			expect(emailWarning).toBeGreaterThanOrEqual(0);
			expect(factsFirst ? factWarning < emailWarning : emailWarning < factWarning).toBe(true);
		}
	});
});
