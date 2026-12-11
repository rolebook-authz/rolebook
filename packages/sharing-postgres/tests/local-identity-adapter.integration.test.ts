import { describe, expect, test } from "bun:test";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateListingCursorKey,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import {
	createPostgresLocalIdentityAdapter,
	createPostgresMembershipWriter,
	createPostgresSharingAdapter,
	type ParameterizedSqlExecutor,
} from "../src/index.js";
import { invitationKey, policy, setup, sharingConfig, user } from "./hierarchy-control-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const tenantId = "t1";
const human = user("bob");
const service = { type: "service", id: "owner" };
const otherService = { type: "service", id: human.id };
const resource = { type: "workspace", id: "w1" } as const;
const recipient = { type: "subject", subject: human } as const;
const page = { type: "workspace", action: "read", limit: 10 } as const;
const evaluatedAt = "2099-01-01T00:00:00.000Z";

test("the configured tenant is mandatory and immutable on every read and fence, even empty batches", async () => {
	const executor: ParameterizedSqlExecutor = {
		async query() {
			throw new Error("Unexpected database read");
		},
		async transaction() {
			throw new Error("Unexpected transaction");
		},
	};
	const options = { executor, table: "people", tenantId };
	for (const bad of [undefined, null, "", "x".repeat(1024)]) {
		expect(() =>
			createPostgresLocalIdentityAdapter({ ...options, tenantId: bad as never }),
		).toThrow("tenant ID");
	}
	const { source, projection, adapterOptions } = createPostgresLocalIdentityAdapter(options);
	options.tenantId = "other";
	const other = { tenantId: "other", subject: human };
	const scope = { ...other, executor, evaluatedAt };
	expect(adapterOptions.pageIdentity.source).toBe(source);
	expect(adapterOptions.pageIdentity.resolver).toBe(projection.identity);
	expect((await source.resolvePrincipal(other)).eligible).toBe(false);
	await expect(source.resolvePrincipal({ tenantId, subject: user("") })).rejects.toThrow("subject");
	expect((await projection.identity.resolvePrincipalInTransaction(scope)).principal.eligible).toBe(
		false,
	);
	expect(
		(await adapterOptions.pageIdentity.resolver.resolveQueryPrincipalInTransaction(scope)).principal
			.eligible,
	).toBe(false);
	for (const subjects of [[], [human]]) {
		expect(await adapterOptions.lockEligibleSubjects({ ...scope, subjects })).toBe(false);
		expect(await adapterOptions.readEligibleSubjects({ ...scope, subjects })).toEqual({
			eligible: false,
			expiryDependencies: [],
		});
	}
	expect(await adapterOptions.revalidateAuthorizationFacts({ ...scope, facts: [] })).toBe(false);
});

const suite = postgresTestUrl ? describe : describe.skip;
suite("local PostgreSQL accounts", () => {
	test("a service can own a resource, only the exact human recipient can accept and list it", async () => {
		const lab = await setup();
		try {
			const { executor, schema, descriptors } = lab;
			await executor.query(`INSERT INTO identity_projection
				VALUES ('t1','service','owner',true,1,'[]','[]','{}',NULL),
				       ('t1','service','bob',true,1,'[]','[]','{}',NULL),
				       ('other','user','bob',true,1,'[]','[]','{}',NULL)`);
			const local = createPostgresLocalIdentityAdapter({
				executor,
				table: [schema, "identity_projection"],
				tenantId,
			});
			const adapter = createPostgresSharingAdapter({
				...local.adapterOptions,
				resource: descriptors.workspace,
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						workspace: { ...sharingConfig("workspace", adapter), adapter },
					} as SharingResourceConfigurations<string, `${string}:${string}`>,
				}),
				identity: local.source,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				listingCursorKey: generateListingCursorKey(),
			});
			await executor.query(
				"INSERT INTO workspace (workspace_id,id,version) VALUES ('t1','w1','v1')",
			);
			expect(
				await adapter.initializeResource({
					tenantId,
					resourceId: resource.id,
					actor: service,
					owner: service,
					occurredAt: new Date(),
				}),
			).toBe("applied");
			const owner = sharing.forTenant({ tenantId, actor: service });
			const member = sharing.forTenant({ tenantId, actor: human });
			expect((await member.listAccessible(page)).resources).toEqual([]);
			expect((await member.authorize({ resource, action: "read" })).allowed).toBe(false);
			const issue = await owner.execute({
				kind: "issueInvitation",
				resource,
				recipient,
				role: "viewer",
				expiresAt: new Date(Date.now() + 60_000),
				idempotencyKey: "invite",
			});
			if (!issue.ok || !issue.invitation) throw new Error(issue.code);
			const accept = {
				kind: "acceptInvitation",
				resource,
				token: issue.invitation.token,
				idempotencyKey: "accept",
			} as const;
			expect(
				await sharing.forTenant({ tenantId, actor: otherService }).execute(accept),
			).toMatchObject({ code: "INVITATION_RECIPIENT_MISMATCH" });
			expect(
				await sharing.forTenant({ tenantId, actor: user("alice") }).execute(accept),
			).toMatchObject({ code: "INVITATION_RECIPIENT_MISMATCH" });
			expect(await member.execute(accept)).toMatchObject({ code: "APPLIED" });
			expect((await member.listAccessible(page)).resources.map((item) => item.resource.id)).toEqual(
				["w1"],
			);
			expect((await member.listAccess({ type: page.type, limit: 10 })).resources).toHaveLength(1);
			expect(
				(await sharing.forTenant({ tenantId: "other", actor: human }).listAccessible(page))
					.resources,
			).toEqual([]);
			const writer = createPostgresMembershipWriter({
				sharing,
				adapter,
				projection: local.projection,
			});
			expect(
				await writer.execute(
					{
						context: { tenantId, actor: service },
						command: { kind: "revokeMember", resource, subject: human, idempotencyKey: "remove" },
						operation: "remove",
						payload: {},
					},
					async (tx) => tx.apply(),
				),
			).toMatchObject({ code: "APPLIED" });
			expect((await member.listAccessible(page)).resources).toEqual([]);
		} finally {
			await lab.close();
		}
	});
	test("eligibility, exact tenant, expiry and revision evidence survive every path", async () => {
		const lab = await setup();
		try {
			const { executor, schema } = lab;
			const { source, projection, adapterOptions } = createPostgresLocalIdentityAdapter({
				executor,
				table: [schema, "identity_projection"],
				tenantId,
			});
			const input = { tenantId, subject: human };
			const principal = await source.resolvePrincipal(input);
			expect(principal).toMatchObject({ eligible: true, assignments: [], groups: [] });
			const match = { tenantId, principal, recipient };
			expect(await source.matchesInvitationRecipient(match)).toBe(true);
			expect(
				await source.matchesInvitationRecipient({
					...match,
					recipient: { type: "email", email: "bob@example.com" },
				}),
			).toBe(false);
			expect(await source.matchesInvitationRecipient({ ...match, tenantId: "other" })).toBe(false);
			expect(
				await source.matchesInvitationRecipient({
					...match,
					principal: { ...principal, tenantScope: { type: "tenant", id: "other" } },
				}),
			).toBe(false);
			expect(
				await source.matchesInvitationRecipient({
					...match,
					principal: { ...principal, eligible: false },
				}),
			).toBe(false);
			expect(
				await source.matchesInvitationRecipient({
					...match,
					principal: { ...principal, group: true },
				}),
			).toBe(false);
			expect((await source.resolvePrincipal({ tenantId, subject: user("missing") })).eligible).toBe(
				false,
			);
			const facts = principal.authorizationFacts ?? [];
			expect(facts).toHaveLength(1);
			expect(await adapterOptions.revalidateAuthorizationFacts({ executor, tenantId, facts })).toBe(
				true,
			);
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1, eligible=false WHERE id='bob'",
			);
			expect(await source.matchesInvitationRecipient(match)).toBe(false);
			expect(await adapterOptions.revalidateAuthorizationFacts({ executor, tenantId, facts })).toBe(
				"conflict",
			);
			const end = "2099-01-01T00:00:00.123456Z";
			await executor.query(
				"UPDATE identity_projection SET eligible=true,revision=revision+1,expires_at=$1 WHERE id='bob'",
				[end],
			);
			const pageInput = { ...input, executor, evaluatedAt };
			const live = await projection.identity.resolveQueryPrincipalInTransaction(pageInput);
			expect(live.expiryDependencies).toEqual([end]);
			expect(live.principal.authorizationFacts?.[0]).not.toHaveProperty("expiresAt");
			const ordinary = await source.resolvePrincipal(input);
			expect(ordinary.authorizationFacts?.[0]?.expiresAt).toBe(Date.parse(end));
			expect(live.revisions[0]?.revision).toBe("3");
			expect(
				await adapterOptions.readEligibleSubjects({ ...pageInput, subjects: [human] }),
			).toEqual({ eligible: true, expiryDependencies: [end] });
			const later = { ...pageInput, evaluatedAt: "2099-01-01T00:00:00.124Z" };
			expect(
				(await projection.identity.resolveQueryPrincipalInTransaction(later)).principal.eligible,
			).toBe(false);
			expect(
				(await adapterOptions.readEligibleSubjects({ ...later, subjects: [human] })).eligible,
			).toBe(false);
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1,expires_at=clock_timestamp()-interval '1 second' WHERE id='bob'",
			);
			expect(await source.matchesInvitationRecipient(match)).toBe(false);
			expect(
				await adapterOptions.lockEligibleSubjects({ executor, tenantId, subjects: [human] }),
			).toBe(false);
		} finally {
			await lab.close();
		}
	});
});
