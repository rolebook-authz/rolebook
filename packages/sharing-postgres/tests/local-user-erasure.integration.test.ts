import { afterEach, describe, expect, test } from "bun:test";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import postgres from "postgres";
import {
	createPostgresLocalIdentityAdapter,
	createPostgresSharingAdapter,
	erasePostgresLocalUser,
	type ParameterizedSqlExecutor,
} from "../src/index.js";
import { createPostgresJsExecutor } from "../src/postgres-js.js";
import { replayActorDigest } from "../src/statements.js";
import { invitationKey, policy, setup, sharingConfig, user } from "./hierarchy-control-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of close.splice(0).reverse()) await cleanup();
});

async function fixture(js = false, uuidTenant = false) {
	const lab = await setup({ uuidTenant });
	close.push(lab.close);
	const { schema, tenant, descriptors } = lab;
	let executor: ParameterizedSqlExecutor = lab.executor;
	if (js && postgresTestUrl) {
		const client = postgres(postgresTestUrl, {
			connection: { search_path: `${schema},pg_catalog` },
			onnotice: () => {},
		});
		close.push(() => client.end());
		executor = createPostgresJsExecutor(client);
	}
	const local = createPostgresLocalIdentityAdapter({
		executor,
		tenantId: tenant,
		table: [schema, "identity_projection"],
	});
	const workspace = createPostgresSharingAdapter({
		...local.adapterOptions,
		resource: descriptors.workspace,
	});
	const folder = createPostgresSharingAdapter({
		...local.adapterOptions,
		resource: descriptors.folder,
	});
	const build = (adapter = folder, identity = local.source) =>
		createSharing({
			definition: defineSharing({
				policy,
				resources: {
					workspace: sharingConfig("workspace", workspace),
					folder: sharingConfig("folder", adapter),
				} as SharingResourceConfigurations<string, `${string}:${string}`>,
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(invitationKey),
		});
	const sharing = build();
	const q = async (text: string, values: readonly string[] = []) =>
		(await executor.query(text, values)).rows;
	const erase = (userId = "erin") => erasePostgresLocalUser({ sharing, tenantId: tenant, userId });
	const family = (type: "workspace" | "folder") =>
		`${descriptors[type].sharingTablePrefix}_rolebook`;
	const seed = async (type: "workspace" | "folder", tenantId = tenant, owner = "alice") => {
		const prefix = family(type);
		await q(`INSERT INTO ${type} (workspace_id, id, version) VALUES ($1,'r','1')`, [tenantId]);
		await q(
			`INSERT INTO ${prefix}_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
VALUES ($1,'r','user',$2,now(),'user','erin')`,
			[tenantId, owner],
		);
		await q(
			`INSERT INTO ${prefix}_member (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at)
VALUES ($1,'r','user','erin','viewer',now(),'user','erin',now()-interval '1 day'),
 ($1,'r','service','erin','viewer',now(),'user','alice',null),
 ($1,'r','user','Erin','viewer',now(),'user','erin',null)`,
			[tenantId],
		);
		await q(
			`INSERT INTO ${prefix}_idempotency (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision,actor_digest)
VALUES ($1,'r','self','fp',1,$2), ($1,'r','other','fp',1,$3)`,
			[
				tenantId,
				replayActorDigest(tenantId, user("erin")),
				replayActorDigest(tenantId, user("alice")),
			],
		);
		await q(
			`INSERT INTO ${prefix}_audit (tenant_id,resource_id,event_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key)
VALUES ($1,'r','left','user','erin','member.left','user','erin',now(),'other'),
 ($1,'gone','grant','user','alice','member.granted','user','erin',now(),'grant'),
 ($1,'r','service','service','erin','member.granted','user','bob',now(),'self')`,
			[tenantId],
		);
	};
	const state = (prefix: string, tenantId = tenant) =>
		q(
			`SELECT subject_type,subject_id,created_by_type,created_by_id FROM ${prefix}_member WHERE tenant_id=$1 ORDER BY subject_type,subject_id COLLATE "C"`,
			[tenantId],
		);
	return {
		lab,
		q,
		seed,
		erase,
		tenant,
		sharing,
		workspace,
		build,
		folder,
		local,
		state,
		w: family("workspace"),
		f: family("folder"),
	};
}

suite("PostgreSQL local user erasure", () => {
	for (const js of [false, true]) {
		test(`one pseudonym across resources and history, isolated by tenant and type (${js ? "postgres.js UUID" : "pg text"})`, async () => {
			const { q, seed, tenant, erase, state, w, f } = await fixture(js, js);
			const other = js ? "bbbbbbbb-bbbb-4444-8444-bbbbbbbbbbbb" : "T1";
			await seed("workspace");
			await seed("folder");
			await seed("workspace", other);
			const otherTenant = async () => ({
				members: await state(w, other),
				history: await q(
					`SELECT actor_type,actor_id,subject_type,subject_id FROM ${w}_audit WHERE tenant_id=$1 ORDER BY event_id`,
					[other],
				),
				retries: await q(
					`SELECT idempotency_key, actor_digest FROM ${w}_idempotency WHERE tenant_id=$1 ORDER BY idempotency_key`,
					[other],
				),
			});
			const untouched = await otherTenant();
			await q(`INSERT INTO ${w}_revision_floor VALUES ($1,'r',8)`, [tenant]);
			await q(
				`INSERT INTO ${w}_invitation
  (tenant_id,resource_id,invitation_id,recipient_subject_type,recipient_subject_id,role,token_digest,expires_at,created_at,created_by_type,created_by_id,consumed_at,consumed_by_type,consumed_by_id,revoked_at,revoked_by_type,revoked_by_id)
VALUES
  ($1,'r','sent','user','bob','viewer','s',now(),now(),'user','erin',null,null,null,null,null,null),
  ($1,'r','received','user','erin','viewer','r',now(),now(),'user','alice',null,null,null,null,null,null),
  ($1,'r','consumed','team','team1','viewer','c',now(),now(),'user','alice',now(),'user','erin',null,null,null),
  ($1,'r','revoked','service','erin','viewer','v',now(),now(),'user','alice',null,null,null,now(),'user','erin')`,
				[tenant],
			);
			await erase();
			const alias = (
				await q(`SELECT actor_id FROM ${w}_audit WHERE tenant_id=$1 AND event_id='left'`, [tenant])
			)[0]?.actor_id;
			expect(alias).toMatch(/^[a-f0-9-]{36}$/);
			await erase();
			for (const prefix of [w, f]) {
				expect(await state(prefix)).toEqual([
					{
						subject_type: "service",
						subject_id: "erin",
						created_by_type: "user",
						created_by_id: "alice",
					},
					{
						subject_type: "user",
						subject_id: "Erin",
						created_by_type: "erased",
						created_by_id: alias,
					},
				]);
				expect(
					await q(`SELECT subject_id, created_by_id FROM ${prefix}_owner WHERE tenant_id=$1`, [
						tenant,
					]),
				).toEqual([{ subject_id: "alice", created_by_id: alias }]);
				expect(
					await q(`SELECT idempotency_key FROM ${prefix}_idempotency WHERE tenant_id=$1`, [tenant]),
				).toEqual([{ idempotency_key: "other" }]);
				expect(
					await q(
						`SELECT actor_type, actor_id, subject_type, subject_id FROM ${prefix}_audit WHERE tenant_id=$1 ORDER BY event_id`,
						[tenant],
					),
				).toEqual([
					{ actor_type: "user", actor_id: "alice", subject_type: "erased", subject_id: alias },
					{ actor_type: "erased", actor_id: alias, subject_type: "erased", subject_id: alias },
					{ actor_type: "service", actor_id: "erin", subject_type: "user", subject_id: "bob" },
				]);
			}
			expect(
				await q(`SELECT invitation_id, revoked_by_type, revoked_by_id FROM ${w}_invitation`),
			).toEqual([{ invitation_id: "revoked", revoked_by_type: "erased", revoked_by_id: alias }]);
			expect(await otherTenant()).toEqual(untouched);
			expect(
				await q(
					"SELECT rolebook_sharing_revision::text AS rev FROM workspace WHERE workspace_id=$1",
					[other],
				),
			).toEqual([{ rev: "0" }]);
			expect(
				await q(
					`SELECT rolebook_sharing_revision::text AS rev, sharing_revision::text AS floor FROM workspace JOIN ${w}_revision_floor ON workspace_id=tenant_id AND id=resource_id WHERE tenant_id=$1`,
					[tenant],
				),
			).toEqual([{ rev: "9", floor: "9" }]);
			expect(await q("SELECT rolebook_sharing_revision::text AS rev FROM folder")).toEqual([
				{ rev: "1" },
			]);
		});
	}

	test("an accepted invitation loses its grant, token and acceptor replay but retains the issuer replay", async () => {
		const { workspace, q, erase, tenant, sharing, w } = await fixture();
		const resource = { type: "workspace", id: "w1" } as const;
		const alice = user("alice");
		const bob = user("bob");
		await q("INSERT INTO workspace (workspace_id,id,version) VALUES ('t1','w1','v1')");
		expect(
			await workspace.initializeResource({
				tenantId: tenant,
				resourceId: resource.id,
				actor: alice,
				owner: alice,
				occurredAt: new Date(),
			}),
		).toBe("applied");
		const issue = await sharing.forTenant({ tenantId: tenant, actor: alice }).execute({
			kind: "issueInvitation",
			resource,
			recipient: { type: "subject", subject: bob },
			role: "viewer",
			expiresAt: new Date(Date.now() + 60_000),
			idempotencyKey: "invite",
		});
		if (!issue.ok || !issue.invitation) throw new Error(issue.code);
		const member = sharing.forTenant({ tenantId: tenant, actor: bob });
		expect(
			await member.execute({
				kind: "acceptInvitation",
				resource,
				token: issue.invitation.token,
				idempotencyKey: "accept",
			}),
		).toMatchObject({ code: "APPLIED" });
		expect((await member.authorize({ resource, action: "read" })).allowed).toBe(true);
		await q(
			"UPDATE identity_projection SET eligible=false,revision=revision+1 WHERE tenant_id='t1' AND id='bob'",
		);
		await erase("bob");
		expect(await q(`SELECT 1 FROM ${w}_invitation`)).toEqual([]);
		expect(await q(`SELECT 1 FROM ${w}_member`)).toEqual([]);
		expect(await q(`SELECT idempotency_key FROM ${w}_idempotency`)).toEqual([
			{ idempotency_key: "invite" },
		]);
		const events = await workspace.listAuditEvents({
			tenantId: tenant,
			resourceId: "w1",
			limit: 10,
		});
		const accepted = events?.events.find((event) => event.action === "invitation.consumed");
		expect(accepted?.actor.type).toBe("erased");
		expect(accepted?.subject).toEqual(accepted?.actor);
	});

	test("refuses live or missing people, invalid identifiers and cross-tenant requests", async () => {
		const { erase, sharing, build, folder, local } = await fixture();
		for (const id of ["alice", "missing"]) await expect(erase(id)).rejects.toThrow("Disable");
		for (const id of ["", "a\0", "\uD800"]) await expect(erase(id)).rejects.toThrow(TypeError);
		await expect(
			erasePostgresLocalUser({ sharing, tenantId: "T1", userId: "erin" }),
		).rejects.toThrow(TypeError);
		await expect(
			erasePostgresLocalUser({
				sharing: build(folder, { ...local.source }),
				tenantId: "t1",
				userId: "erin",
			}),
		).rejects.toThrow(TypeError);
	});

	test("a refusal in a later family rolls back all earlier data and revisions", async () => {
		const { q, seed, erase, state, w, f } = await fixture();
		await seed("workspace");
		await seed("folder", "t1", "erin");
		const initial = await state(w);
		await expect(erase()).rejects.toThrow("Transfer ownership");
		await q(`UPDATE ${f}_owner SET subject_id='alice'`);
		await q(`UPDATE ${f}_idempotency SET actor_digest=NULL`);
		await expect(erase()).rejects.toThrow("Unattributed");
		await q(`UPDATE ${f}_idempotency SET actor_digest='corrupt'`);
		await expect(erase()).rejects.toThrow("Unattributed");
		await q(`DELETE FROM ${f}_idempotency`);
		await q(`INSERT INTO ${f}_invitation (tenant_id,resource_id,invitation_id,recipient_email,role,token_digest,expires_at,created_at,created_by_type,created_by_id)
VALUES ('t1','r','old','unknown@example.org','viewer','old',now(),now(),'user','alice')`);
		await expect(erase()).rejects.toThrow("Unresolved email");
		await q(`DELETE FROM ${f}_invitation`);
		await q(`DELETE FROM ${f}_owner`);
		await expect(erase()).rejects.toThrow("Incomplete sharing revision");
		expect(await state(w)).toEqual(initial);
		expect(await q("SELECT rolebook_sharing_revision::text AS rev FROM workspace")).toEqual([
			{ rev: "0" },
		]);
		expect(await q(`SELECT actor_id FROM ${w}_audit WHERE event_id='left'`)).toEqual([
			{ actor_id: "erin" },
		]);
		expect(await q(`SELECT idempotency_key FROM ${w}_idempotency`)).toHaveLength(2);
	});

	test("checks for silently suppressed writes", async () => {
		const { q, seed, w, erase, state } = await fixture();
		await seed("workspace");
		const before = await state(w);
		await q(
			"CREATE FUNCTION suppress() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
		);
		await q(
			`CREATE TRIGGER suppress BEFORE DELETE ON ${w}_member FOR EACH ROW EXECUTE FUNCTION suppress()`,
		);
		await expect(erase()).rejects.toThrow("Sharing references remain");
		expect(await state(w)).toEqual(before);
	});

	test("a simultaneous retry cannot double advance revisions or split pseudonyms", async () => {
		const { q, seed, erase, w, f } = await fixture();
		await seed("workspace");
		await seed("folder");
		await Promise.all([erase(), erase()]);
		expect(
			await q(
				"SELECT rolebook_sharing_revision::text AS rev FROM workspace UNION ALL SELECT rolebook_sharing_revision::text FROM folder",
			),
		).toEqual([{ rev: "1" }, { rev: "1" }]);
		expect(
			await q(
				`SELECT actor_id FROM ${w}_audit WHERE actor_type='erased' UNION SELECT actor_id FROM ${f}_audit WHERE actor_type='erased'`,
			),
		).toHaveLength(1);
	});

	test("a concurrent reactivation forces a fresh eligibility check", async () => {
		const { lab, q, seed, erase, state, w } = await fixture();
		await seed("workspace");
		const before = await state(w);
		lab.trace.hook = async (sql) => {
			if (!sql.includes("SELECT eligible FROM")) return;
			lab.trace.hook = undefined;
			await q(
				"UPDATE identity_projection SET eligible=true,revision=revision+1 WHERE tenant_id='t1' AND id='erin'",
			);
		};
		await expect(erase()).rejects.toThrow("Disable");
		expect(await state(w)).toEqual(before);
	});

	test("requires the same original projection for every resource and rejects ambiguous requests", async () => {
		const { lab, build, sharing } = await fixture();
		const request = { sharing, tenantId: "t1", userId: "erin" };
		const other = createPostgresLocalIdentityAdapter({
			executor: lab.executor,
			table: [lab.schema, "identity_projection"],
			tenantId: "t1",
		});
		const lookalike = createPostgresSharingAdapter({
			...other.adapterOptions,
			resource: lab.descriptors.folder,
		});
		await expect(erasePostgresLocalUser({ ...request, sharing: build(lookalike) })).rejects.toThrow(
			"same local account",
		);
		const extra = { ...request, dryRun: true };
		await expect(erasePostgresLocalUser(extra)).rejects.toThrow(TypeError);
		await expect(
			erasePostgresLocalUser({
				...request,
				get userId(): string {
					throw new Error("getter invoked");
				},
			}),
		).rejects.toThrow(TypeError);
		await expect(erasePostgresLocalUser({ ...request, tenantId: "\uD800" })).rejects.toThrow(
			TypeError,
		);
	});

	test("refuses an enrolled tenant", async () => {
		const { lab, erase } = await fixture();
		await lab.activateTenant();
		await expect(erase()).rejects.toMatchObject({ reason: "enrolled" });
	});
});
