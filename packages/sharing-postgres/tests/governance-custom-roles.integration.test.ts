import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type RolebookPolicy, trustedResource } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateInvitationTokenKey,
	governanceMembershipWitnessId,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import { createPostgresGovernanceAttachment } from "../src/governance-attachment.js";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type SqlValue,
} from "../src/index.js";
import { postgresTestUrl as url } from "./postgres-gate.js";

/** Resource types on one binding, with tenant custom roles from a versioned policy. */
const TYPES = ["project", "document", "folder"] as const;
type ResourceType = (typeof TYPES)[number];
const ACTIONS = ["read", "comment", "manage", "transfer"];
const REVIEWER = "custom:reviewer" as const;
type Role = "manager" | "editor" | "viewer" | typeof REVIEWER;
const user = (id: string) => ({ type: "user", id });
type Person = ReturnType<typeof user>;
const owner = user("owner");
const carol = user("carol");
const nina = user("nina");
const dave = user("dave");
const erin = user("erin");
const mallory = user("mallory");
const people = [owner, carol, nina, dave, erin, mallory];

const allow = (type: string, actions: readonly string[]) =>
	actions.map((action) => ({ effect: "allow" as const, permission: `${type}:${action}` }));
const policyWithEditor = (editor: readonly string[], inheriting = false): RolebookPolicy => ({
	resources: {
		folder: { actions: ACTIONS },
		project: { ...(inheriting && { parent: "folder" }), actions: ACTIONS },
		document: { actions: ACTIONS },
	},
	roles: Object.fromEntries(
		TYPES.flatMap((type) => [
			...["owner", "manager"].map((role) => [
				`${type}_${role}`,
				{
					scope: type,
					rules: [
						...allow(type, ACTIONS),
						...(inheriting && type === "folder" ? allow("project", ACTIONS) : []),
					],
				},
			]),
			[`${type}_editor`, { scope: type, rules: allow(type, editor) }],
			[`${type}_viewer`, { scope: type, rules: allow(type, ["read"]) }],
		]),
	),
});
const configuration = (type: ResourceType) => ({
	memberRoles: { manager: `${type}_manager`, editor: `${type}_editor`, viewer: `${type}_viewer` },
	ownershipRole: `${type}_owner`,
	actions: { read: `${type}:read` },
	management: {
		members: `${type}:manage`,
		invitations: `${type}:manage`,
		ownership: `${type}:transfer`,
	},
});
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

/**
 * Every resource starts with `owner`, except the listed ones. With `inheriting`, the projects are
 * in folder `r1` and take its members' access; otherwise no project has a folder.
 */
async function world(
	owners: Partial<Record<`${ResourceType}:${string}`, Person>> = {},
	inheriting = false,
) {
	const policy = policyWithEditor(["read", "comment"], inheriting);
	const schema = `rb_gov_custom_${randomBytes(6).toString("hex")}`;
	const pool = new Pool({
		connectionString: url,
		max: 4,
		options: `-c search_path=${schema},pg_catalog`,
	});
	await pool.query(`CREATE SCHEMA ${schema}`);
	const executor = createPgExecutor(pool);
	const query = async (sql: string, values: readonly SqlValue[] = []) =>
		(await executor.query<Record<string, unknown>>(sql, values)).rows;
	const closeDatabase = async () => {
		await pool.query(`DROP SCHEMA ${schema} CASCADE`);
		await pool.end();
	};
	const descriptor = (type: ResourceType) => ({
		resourceType: type,
		table: [schema, type] as const,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		governance: { tablePrefix: "gov" },
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type, id: String(row.id) },
				inheriting && type === "project" ? [{ type: "folder", id: "r1" }] : [],
				{},
			),
	});
	const migrate = (resource: ReturnType<typeof descriptor>) =>
		applyPostgresMigrations(executor, createResourceSharingMigrations(resource));
	await applyPostgresMigrations(executor, createPolicyStoreMigrations({ schema }));
	const store = createPostgresPolicyStore({ executor, schema });
	const policyFence = createPostgresPolicyFence({ schema });
	const eligibility = createPostgresMembershipEligibilityFence({
		table: [schema, "org_member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	for (const type of TYPES) {
		await query(
			`CREATE TABLE ${type} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
		);
		await migrate(descriptor(type));
		for (const id of ["r1", "r2"])
			await query(`INSERT INTO ${type} (workspace_id, id, version) VALUES ('w', $1, '1')`, [id]);
	}
	await query(
		"CREATE TABLE org_member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))",
	);
	for (const person of people) await query("INSERT INTO org_member VALUES ('w', $1)", [person.id]);

	// The rule is off while a test seeds memberships, and on for everything it asserts.
	let governed = false;
	const binding = { executor, policyFence, identity };
	const attachments = Object.fromEntries(
		TYPES.map((type) => {
			const { memberRoles, ownershipRole, management } = configuration(type);
			return [
				type,
				createPostgresGovernanceAttachment({
					executor,
					schema,
					tablePrefix: "gov",
					requestTtlMs: 3_600_000,
					restoreEpoch: "epoch-1",
					evidenceSources: { identity: "none", groups: "none" },
					binding,
					eligibility,
					policyFence,
					policyStore: store,
					policy,
					governingRule: async (_tenantId, _resourceId, _command, scope) =>
						governed && scope.resourceType === "project"
							? {
									policyRevision: "1",
									tenantRoleRevision: "1",
									governanceRuleId: "rule",
									governanceRuleRevision: "1",
									threshold: 1,
								}
							: "clear",
					sharing: {
						resourceType: type,
						memberRoles,
						ownershipRole,
						management: { members: management.members, ownership: management.ownership },
						...(inheriting ? { inheritingTypes: ["project"] } : {}),
					},
				}),
			];
		}),
	) as Record<ResourceType, ReturnType<typeof createPostgresGovernanceAttachment>>;
	const adapters = Object.fromEntries(
		TYPES.map((type) => [
			type,
			createPostgresSharingAdapter({
				executor,
				resource: descriptor(type),
				...attachments[type].adapterOptions,
			}),
		]),
	) as Record<ResourceType, ReturnType<typeof createPostgresSharingAdapter>>;
	const invitationTokens = createHmacInvitationTokens(generateInvitationTokenKey());
	const open = (type: ResourceType) =>
		createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: { ...configuration("project"), adapter: adapters.project },
					document: { ...configuration("document"), adapter: adapters.document },
					folder: { ...configuration("folder"), adapter: adapters.folder },
				},
			}),
			identity,
			invitationTokens,
			governance: attachments[type].attachment,
			policyStore: store,
		});
	const sharing = {
		project: await open("project"),
		document: await open("document"),
		folder: await open("folder"),
	};
	for (const type of TYPES)
		for (const id of ["r1", "r2"]) {
			const by = owners[`${type}:${id}`] ?? owner;
			await adapters[type].initializeResource({
				tenantId: "w",
				resourceId: id,
				owner: by,
				actor: by,
				occurredAt: new Date(),
			});
		}

	let sequence = 0;
	const as = (type: ResourceType, actor: Person) =>
		sharing[type].forTenant({ tenantId: "w", actor });
	const governance = (actor: Person) => {
		const session = as("project", actor).governance;
		if (!session) throw new Error("governance is not attached");
		return session;
	};
	const refresh = async () => {
		for (const type of TYPES) await sharing[type].refresh();
	};
	const roleCommand = async (
		type: ResourceType,
		kind: "define" | "remove",
		denied: readonly string[] = [],
	) => {
		const { customRoles } = sharing[type];
		const listed = await customRoles.list({ tenantId: "w" });
		if (!listed.ok) throw new Error(listed.code);
		const command = {
			tenantId: "w",
			expectedRevision: listed.revision,
			actor: owner,
			resourceType: type,
			name: REVIEWER,
		};
		const result =
			kind === "remove"
				? await customRoles.remove(command)
				: await customRoles.define({
						...command,
						template: type === "folder" ? "manager" : "editor",
						rules: [
							...(type === "folder"
								? allow("project", ["read", "manage"])
								: allow(type, ["comment"])),
							...denied.map((action) => ({
								effect: "deny" as const,
								permission: `${type}:${action}`,
							})),
						],
					});
		expect(result.ok).toBe(true);
		await refresh();
	};
	const file = async (
		requester: Person,
		id: string,
		change: Record<string, unknown> & { readonly target: Person },
	) => {
		const requestId = createGovernanceRequestId({ tenantId: "w", actor: requester });
		const incarnation = String(
			(
				await query(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = 'w' AND resource_id = $1",
					[id],
				)
			)[0]?.incarnation_id,
		);
		const answer = await governance(requester).request({
			requestId,
			resource: { type: "project", id, incarnation },
			...change,
		} as Parameters<ReturnType<typeof governance>["request"]>[0]);
		return { requestId, status: answer.status };
	};
	return {
		sharing,
		governance,
		roleCommand,
		file,
		govern: () => {
			governed = true;
		},
		/** An ungoverned direct grant by the resource's own owner. */
		async grant(type: ResourceType, id: string, subject: Person, role: Role, by = owner) {
			expect(
				await as(type, by).execute({
					kind: "grantRole",
					resource: { type, id },
					subject,
					role,
					idempotencyKey: `grant-${++sequence}`,
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
		},
		/** Request, one approval, and apply by the requester: the three answers in order. */
		async run(
			id: string,
			change: Record<string, unknown> & { readonly target: Person },
			{ requester = owner, approver = carol } = {},
		) {
			const { requestId, status } = await file(requester, id, change);
			const approved = await governance(approver).approve(requestId);
			const applied = await governance(requester).apply(requestId);
			return [status, approved.status, applied.status];
		},
		async role(id: string, subject: Person) {
			const rows = await query(
				"SELECT role FROM project_rolebook_member WHERE tenant_id = 'w' AND resource_id = $1 AND subject_id = $2",
				[id, subject.id],
			);
			return rows[0]?.role;
		},
		async makeUnavailable(cause: "removed" | "exceeds_template") {
			if (cause === "removed") return roleCommand("project", "remove");
			const draft = await sharing.project.policies.saveDraft({
				policy: policyWithEditor(["read"]),
				actor: owner,
			});
			if (!draft.ok) throw new Error(draft.code);
			expect(
				await sharing.project.policies.publish({
					digest: draft.digest,
					expectedGeneration: "1",
					actor: owner,
				}),
			).toMatchObject({ ok: true });
			await refresh();
			expect(await sharing.project.customRoles.list({ tenantId: "w" })).toMatchObject({
				roles: [{ name: REVIEWER, status: "exceeds_template" }],
			});
		},
		canRead: async (actor: Person, id: string) =>
			(
				await as("project", actor).authorize({
					resource: { type: "project", id },
					action: "read",
				})
			).allowed,
		close: closeDatabase,
	};
}
type World = Awaited<ReturnType<typeof world>>;

async function inWorld(
	owners: Parameters<typeof world>[0],
	scenario: (w: World) => Promise<void>,
	inheriting = false,
): Promise<void> {
	const w = await world(owners, inheriting);
	try {
		await scenario(w);
	} finally {
		await w.close();
	}
}

const held = (target: Person, role: string) => ({
	target,
	prior: {
		kind: "membership",
		membershipId: governanceMembershipWitnessId(target),
		role,
		expiresAt: null,
	},
});
const revoke = (target: Person, role: string) => ({ kind: "revokeMember", ...held(target, role) });
const change = (target: Person, from: string, role: string) => ({
	kind: "changeRole",
	role,
	expiresAt: null,
	...held(target, from),
});
const grant = (target: Person, role: string) => ({
	kind: "grantRole",
	target,
	role,
	expiresAt: null,
	prior: { kind: "absent" },
});
// The request, one approval that meets the threshold but is not yet applied, and the apply.
const APPLIED: Awaited<ReturnType<World["run"]>> = ["PENDING", "PENDING", "APPLIED"];

describe.skipIf(!url)("governed sharing with custom roles (PostgreSQL)", () => {
	test("a custom role granted on another resource type cannot block a removal", () =>
		inWorld({ "document:r1": mallory }, async (w) => {
			await w.roleCommand("document", "define");
			await w.grant("project", "r1", carol, "manager");
			await w.grant("project", "r1", mallory, "editor");
			await w.grant("project", "r1", dave, "viewer");
			// Mallory shares a document of their own with the owner and with the approver.
			await w.grant("document", "r1", owner, REVIEWER, mallory);
			await w.grant("document", "r1", carol, REVIEWER, mallory);
			w.govern();
			expect(await w.run("r1", revoke(mallory, "editor"))).toEqual(APPLIED);
			expect(await w.role("r1", mallory)).toBeUndefined();
			expect(await w.canRead(mallory, "r1")).toBe(false);
			// The rows stay when the tenant removes the role: they still say nothing about a project.
			await w.roleCommand("document", "remove");
			expect(await w.run("r1", revoke(dave, "viewer"))).toEqual(APPLIED);
			expect(await w.role("r1", dave)).toBeUndefined();
		}));

	test("approvers and targets may hold custom roles on several resource types", () =>
		inWorld({}, async (w) => {
			for (const type of ["project", "document"] as const) await w.roleCommand(type, "define");
			for (const manager of [carol, nina]) await w.grant("project", "r1", manager, "manager");
			for (const person of [carol, dave, erin]) await w.grant("document", "r1", person, REVIEWER);
			w.govern();
			expect(await w.run("r1", grant(erin, REVIEWER))).toEqual(APPLIED);
			expect(await w.role("r1", erin)).toBe(REVIEWER);
			expect(await w.run("r1", change(erin, REVIEWER, "viewer"))).toEqual(APPLIED);
			expect(await w.run("r1", grant(dave, REVIEWER))).toEqual(APPLIED);
			expect(await w.run("r1", revoke(dave, REVIEWER))).toEqual(APPLIED);
			expect(await w.run("r1", revoke(carol, "manager"), { approver: nina })).toEqual(APPLIED);
			expect(await w.role("r1", carol)).toBeUndefined();
		}));

	test("a custom role on the parent folder lets its holder approve a request on the project", () =>
		inWorld(
			{},
			async (w) => {
				await w.roleCommand("folder", "define");
				await w.grant("folder", "r1", carol, REVIEWER);
				w.govern();
				const { requestId, status } = await w.file(nina, "r1", grant(erin, "viewer"));
				expect(status).toBe("PENDING");
				// Somebody without that role has no authority there.
				expect(await w.governance(dave).approve(requestId)).not.toEqual({ status: "PENDING" });
				expect(await w.governance(carol).approve(requestId)).toEqual({ status: "PENDING" });
				expect(await w.governance(carol).apply(requestId)).toEqual({ status: "APPLIED" });
				expect(await w.role("r1", erin)).toBe("viewer");
			},
			true,
		));

	test("the owner's own request lifts a deny only once its custom role is removed", () =>
		inWorld({}, async (w) => {
			await w.roleCommand("project", "define", ["read"]);
			for (const manager of [carol, nina]) await w.grant("project", "r1", manager, "manager");
			for (const person of [dave, erin, mallory]) await w.grant("project", "r1", person, REVIEWER);
			w.govern();
			// Live: somebody else files, and the owner approves.
			expect(await w.run("r1", revoke(dave, REVIEWER))).toEqual(["PENDING", "PENDING", "REFUSED"]);
			expect(await w.role("r1", dave)).toBe(REVIEWER);
			expect(
				await w.run("r1", revoke(erin, REVIEWER), { requester: nina, approver: owner }),
			).toEqual(APPLIED);
			expect(await w.role("r1", erin)).toBeUndefined();
			await w.roleCommand("project", "remove");
			expect(await w.run("r1", revoke(dave, REVIEWER))).toEqual(APPLIED);
			expect(await w.role("r1", dave)).toBeUndefined();
			expect(await w.run("r1", change(mallory, REVIEWER, "viewer"))).toEqual(APPLIED);
			expect(await w.canRead(mallory, "r1")).toBe(true);
		}));

	test("a request with another membershipId is filed, and refused when it is applied", () =>
		inWorld({}, async (w) => {
			await w.grant("project", "r1", carol, "manager");
			await w.grant("project", "r1", dave, "viewer");
			w.govern();
			const command = revoke(dave, "viewer");
			expect(
				await w.run("r1", { ...command, prior: { ...command.prior, membershipId: "row-1" } }),
			).toEqual(["PENDING", "PENDING", "REFUSED"]);
			expect(await w.role("r1", dave)).toBe("viewer");
			expect(await w.run("r1", command)).toEqual(APPLIED);
		}));

	for (const cause of ["removed", "exceeds_template"] as const)
		describe(`a member whose custom role is unavailable: ${cause}`, () => {
			const unavailable = (scenario: (w: World) => Promise<void>) => () =>
				inWorld({}, async (w) => {
					await w.roleCommand("project", "define");
					for (const id of ["r1", "r2"]) {
						for (const manager of [carol, nina]) await w.grant("project", id, manager, "manager");
						await w.grant("project", id, dave, REVIEWER);
					}
					await w.makeUnavailable(cause);
					w.govern();
					await scenario(w);
				});

			test(
				"does not stop requests about other members",
				unavailable(async (w) => {
					expect(await w.run("r1", grant(erin, "viewer"))).toEqual(APPLIED);
					expect(await w.run("r1", change(erin, "viewer", "editor"))).toEqual(APPLIED);
					expect(await w.run("r1", revoke(erin, "editor"), { requester: nina })).toEqual(APPLIED);
					expect(await w.role("r1", dave)).toBe(REVIEWER);
				}),
			);

			test(
				"is removed or given another role by the resource owner's request",
				unavailable(async (w) => {
					expect(await w.run("r1", revoke(dave, REVIEWER))).toEqual(APPLIED);
					expect(await w.role("r1", dave)).toBeUndefined();
					expect(await w.run("r2", change(dave, REVIEWER, "viewer"))).toEqual(APPLIED);
					expect(await w.role("r2", dave)).toBe("viewer");
				}),
			);

			test(
				"is removed on someone else's request only once the owner approves",
				unavailable(async (w) => {
					const { requestId, status } = await w.file(nina, "r1", revoke(dave, REVIEWER));
					expect(status).toBe("PENDING");
					// Only the owner's authority reaches a role whose rules nobody can read any more.
					expect(await w.governance(carol).approve(requestId)).toEqual({ status: "UNAVAILABLE" });
					expect(await w.governance(carol).reject(requestId)).toEqual({ status: "UNAVAILABLE" });
					expect(await w.governance(nina).apply(requestId)).toEqual({ status: "PENDING" });
					expect(await w.role("r1", dave)).toBe(REVIEWER);
					expect(await w.governance(owner).approve(requestId)).toEqual({ status: "PENDING" });
					expect(await w.governance(nina).apply(requestId)).toEqual({ status: "APPLIED" });
					expect(await w.role("r1", dave)).toBeUndefined();
				}),
			);

			test(
				"cannot approve anything on that resource",
				unavailable(async (w) => {
					const { requestId } = await w.file(owner, "r1", grant(erin, "viewer"));
					expect(await w.governance(dave).approve(requestId)).toEqual({ status: "UNAVAILABLE" });
					expect(await w.governance(owner).apply(requestId)).toEqual({ status: "PENDING" });
					expect(await w.role("r1", erin)).toBeUndefined();
				}),
			);
		});
});
