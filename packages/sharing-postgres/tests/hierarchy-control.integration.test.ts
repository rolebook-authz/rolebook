import { expect, test } from "bun:test";
/**
 * C1 authenticated hierarchy control v4 on REAL PostgreSQL: the HELD branded control facade over
 * one private capture shared with the command
 * facade. Every lifecycle effect here is reached ONLY through `createPostgresHierarchyControl` actor
 * methods or its internal operator/server jobs; the dormant store's fixture `enroll` is never used.
 * Covered on the server: the exact SQL lock trace (T0 → B X → A X → H X → header → R S → G/T S →
 * E/I S → effects → J, P absent), B X fencing a writer during final activation, alias refusal before
 * SQL, J replay/conflicts and atomic rollback, readmit, verifier/repair/release, rotation and the
 * five construction proofs.
 */
import { createHash } from "node:crypto";
import { definePolicy } from "@rolebook/core";
import { HierarchyUnavailableError, policyDigest } from "@rolebook/sharing";
import {
	controlActivate,
	getVersionedTransactionRuntime,
	HierarchyControlOutcome,
	hierarchyReadRuntime,
} from "@rolebook/sharing/internal/transaction-runtime";
import corpus from "../../sharing-testkit/fixtures/hierarchy-readmission-v1.json";
import { exerciseEpochRotation } from "../../sharing/tests/hierarchy-epoch-scenarios.js";
import { postgresHierarchyAuthorityOf } from "../src/hierarchy-commands.js";
import {
	createPostgresHierarchyControl,
	isPostgresHierarchyControl,
	postgresHierarchyControlAuthorityOf,
	postgresHierarchyControlCommandsOf,
	postgresHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import {
	createPostgresHierarchyStore,
	HIERARCHY_CONTROL_PREFIX,
	postgresControlSession,
} from "../src/hierarchy-store.js";
import * as packageRoot from "../src/index.js";
import {
	createPostgresHierarchyControl as publicControl,
	rotatePostgresHierarchyEpoch,
} from "../src/inherited-sharing.js";
import { quoteIdentifier } from "../src/schema.js";
import { withSerializableRetry } from "../src/sql.js";
import {
	controlRanks,
	EPOCH,
	errorReferenceCapture,
	expectCanonicalOrder,
	policy,
	policy2,
	postgresTest,
	publish,
	ref,
	refusal,
	resources,
	setup,
	TENANT_UUID,
	user,
} from "./hierarchy-control-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

test("group-graph share rank matches only the quoted relation", () => {
	const share = `SELECT team_type FROM "rb"."rolebook_control_group_graph" WHERE tenant_id = $1 FOR SHARE`;
	expect(controlRanks([{ text: share, values: ["t"] }])).toMatchObject([{ rank: 3.25 }]);
	for (const text of [
		`SELECT 1 FROM "rb"."rolebook_control_group_node" FOR SHARE`,
		`SELECT 1 FROM "rb"."rolebook_control_group_edge" FOR SHARE`,
		`SELECT 1 FROM "rb"."rolebook_control_group_graph_extra" FOR SHARE`,
		`SELECT 1 FROM "rb"."rolebook_control_group_graph" FOR UPDATE`,
		`SELECT 1 FROM rolebook_control_group_graph FOR SHARE`,
	])
		expect(() => controlRanks([{ text, values: [] }])).toThrow(/unclassified lock statement/);
});

postgresTest(
	"public epoch rotation enforces coordinator history, scope and both lease boundaries",
	async () => {
		const fx = await setup({ inheriting: true });
		try {
			await fx.activateTenant();
			const next = publicControl((await fx.deployment("epoch-2")).options);
			await exerciseEpochRotation(
				fx.tenant,
				(provider) => rotatePostgresHierarchyEpoch(next, fx.tenant, provider),
				async () => (await fx.admission())?.authority_epoch,
			);
		} finally {
			await fx.close();
		}
	},
);
postgresTest(
	"enroll: T0 → B X → A X → header CAS → R S → G/T S → E/I S → effects → J; P absent; one J; header bound",
	async () => {
		const fx = await setup();
		try {
			expect(await fx.header()).toEqual([{ state: "unbound", codec: null }]);
			fx.trace.statements.length = 0;
			const result = await fx.as("alice").enroll({ idempotencyKey: "k" });
			expect(result).toMatchObject({ status: "enrolled" });
			const ranks = controlRanks(fx.trace.statements);
			expectCanonicalOrder(ranks);
			expect(ranks.some((entry) => entry.rank === 7)).toBe(false);
			expect(ranks[0]?.rank).toBe(0);
			expect(ranks.at(-1)?.rank).toBe(9);
			for (const rank of [1, 2, 3.25, 3.5, 4, 5, 6, 8, 9])
				expect({ rank, present: ranks.some((entry) => entry.rank === rank) }).toEqual({
					rank,
					present: true,
				});
			const graphShare = ranks.findIndex((entry) => entry.rank === 3.25);
			const admission = ranks.findIndex((entry) => entry.rank === 2);
			const hierarchy = ranks.findIndex((entry) => entry.rank === 3);
			const bootstrap = ranks.findIndex((entry) => entry.rank === 4);
			expect(graphShare).toBeGreaterThan(admission);
			if (hierarchy !== -1) expect(graphShare).toBeGreaterThan(hierarchy);
			expect(graphShare).toBeLessThan(bootstrap);
			expect(await fx.header()).toEqual([{ state: "bound", codec: "text" }]);
			expect(await fx.admission()).toMatchObject({ state: "building", receipt_digest: null });
			expect(await fx.barrier()).toMatchObject({
				mark: (result as { lifecycleGeneration: string }).lifecycleGeneration,
			});
			expect(await fx.receipts()).toEqual([
				{
					idempotency_key: "k",
					operation: "enroll",
					result_kind: "enrolled",
					authority_epoch: EPOCH,
				},
			]);
			// Replay: same result, rolled back (B unchanged), no second J.
			const b = await fx.barrier();
			expect(await fx.as("alice").enroll({ idempotencyKey: "k" })).toEqual(result);
			expect(await fx.barrier()).toEqual(b);
			expect(await fx.as("alice").enroll({ idempotencyKey: "k2" })).toEqual({
				status: "already_enrolled",
				state: "building",
			});
			expect(await fx.receipts()).toHaveLength(1);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"deny / identity deny / ineligible / identity unavailable / J-insert failure roll back A, H, B and J atomically",
	async () => {
		const fx = await setup();
		try {
			for (const actor of ["bob", "nora", "erin"])
				expect({
					actor,
					result: await fx.as(actor).enroll({ idempotencyKey: `k-${actor}` }),
				}).toEqual({
					actor,
					result: { status: "denied" },
				});
			await refusal(fx.as("zed").enroll({ idempotencyKey: "k-zed" }), "identity_unavailable");
			// A failure at the very last statement (the J insert) rolls every effect back.
			fx.trace.hook = (text) => {
				if (/insert into .*_control_receipt/i.test(text)) throw new Error("injected J failure");
			};
			await expect(fx.as("alice").enroll({ idempotencyKey: "k" })).rejects.toThrow(
				"injected J failure",
			);
			fx.trace.hook = undefined;
			expect(await fx.admission()).toBeUndefined();
			expect((await fx.barrier())?.mark ?? null).toBeNull();
			expect(await fx.receipts()).toEqual([]);
			expect(await fx.q(`SELECT 1 FROM ${fx.tables.hierarchyTenant}`)).toHaveLength(0);
			expect(await fx.header()).toEqual([{ state: "unbound", codec: null }]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"codec v3: a uuid alias spelling is refused before ANY SQL; the canonical key enrolls and binds uuid",
	async () => {
		const fx = await setup({ uuidTenant: true });
		try {
			fx.trace.statements.length = 0;
			expect(() =>
				fx.control.forTenant({ tenantId: TENANT_UUID.toUpperCase(), actor: user("alice") }),
			).toThrow(TypeError);
			expect(() => fx.operations.rotateAuthorityEpoch(`{${TENANT_UUID}}`)).toThrow(TypeError);
			expect(fx.trace.statements).toEqual([]);
			expect(await fx.as("alice").enroll({ idempotencyKey: "k" })).toMatchObject({
				status: "enrolled",
			});
			expect(await fx.header()).toEqual([{ state: "bound", codec: "uuid" }]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"final activation: B X (a real barrier UPDATE) waits for an in-flight writer's B S and fences it after",
	async () => {
		const fx = await setup();
		const writer = new Bun.SQL({ url: postgresTestUrl as string, max: 1 });
		try {
			expect(await fx.as("alice").enroll({ idempotencyKey: "e" })).toMatchObject({
				status: "enrolled",
			});
			expect(await fx.operations.runInventoryBatch(fx.tenant)).toEqual({ status: "complete" });
			// A writer transaction holds B S (its prefix's exact barrier share lock).
			let release: () => void = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let locked: () => void = () => {};
			const lockedNow = new Promise<void>((resolve) => {
				locked = resolve;
			});
			const writing = writer.begin(async (tx) => {
				await tx.unsafe(
					`SELECT revision FROM ${fx.tables.barrier} WHERE tenant_id = $1 FOR SHARE`,
					[fx.tenant],
				);
				locked();
				await held;
			});
			await lockedNow;
			const activation = fx.as("alice").activate({ idempotencyKey: "a" });
			// The activation's B X UPDATE is blocked on the writer's B S.
			const deadline = Date.now() + 5_000;
			for (;;) {
				const waiting = await fx.q(
					`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%update%' || $1 || '%'`,
					[`${HIERARCHY_CONTROL_PREFIX}_tenant_writer_barrier`],
				);
				if (waiting.length > 0) break;
				if (Date.now() > deadline) throw new Error("activation never blocked on B");
				await Bun.sleep(10);
			}
			expect(await fx.admission()).toMatchObject({ state: "building" });
			release();
			await writing;
			expect(await activation).toMatchObject({ status: "activated" });
			// Reverse: a writer's B S waits for an activation-like B X holder.
			const holder = new Bun.SQL({ url: postgresTestUrl as string, max: 1 });
			try {
				let done: () => void = () => {};
				const finish = new Promise<void>((resolve) => {
					done = resolve;
				});
				let started: () => void = () => {};
				const startedNow = new Promise<void>((resolve) => {
					started = resolve;
				});
				const exclusive = holder.begin(async (tx) => {
					await tx.unsafe(
						`UPDATE ${fx.tables.barrier} SET revision = revision + 1 WHERE tenant_id = $1`,
						[fx.tenant],
					);
					started();
					await finish;
				});
				await startedNow;
				const share = writer.begin((tx) =>
					tx.unsafe(`SELECT revision FROM ${fx.tables.barrier} WHERE tenant_id = $1 FOR SHARE`, [
						fx.tenant,
					]),
				);
				const race = await Promise.race([
					share.then(() => "writer"),
					Bun.sleep(300).then(() => "blocked"),
				]);
				expect(race).toBe("blocked");
				done();
				await exclusive;
				await share;
			} finally {
				await holder.close();
			}
		} finally {
			await writer.close();
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"activation/readmit/structure/verifier/release/rotation lock traces are canonical with P absent",
	async () => {
		const fx = await setup();
		try {
			const check = async (label: string, work: () => Promise<unknown>) => {
				fx.trace.statements.length = 0;
				const result = await work();
				const ranks = controlRanks(fx.trace.statements);
				try {
					expectCanonicalOrder(ranks);
				} catch (error) {
					throw new Error(`${label}: ${(error as Error).message}`);
				}
				expect({ label, p: ranks.some((entry) => entry.rank === 7) }).toEqual({ label, p: false });
				return result;
			};
			await check("enroll", () => fx.as("alice").enroll({ idempotencyKey: "e" }));
			expect(await check("inventory", () => fx.operations.runInventoryBatch(fx.tenant))).toEqual({
				status: "complete",
			});
			expect(
				await check("activate", () => fx.as("alice").activate({ idempotencyKey: "a" })),
			).toMatchObject({
				status: "activated",
			});
			await publish(fx.store, policy2);
			expect(
				await check("readmit", () => fx.as("alice").activate({ idempotencyKey: "r" })),
			).toEqual({
				status: "inventory_incomplete",
			});
			expect(await fx.admission()).toMatchObject({
				state: "building",
				policy_generation: "2",
				receipt_digest: null,
			});
			await fx.operations.runInventoryBatch(fx.tenant);
			expect(await fx.as("alice").activate({ idempotencyKey: "a2" })).toMatchObject({
				status: "activated",
			});
			await fx.q(
				`INSERT INTO ${fx.tables.link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES ($1, 'workspace', 'w1', NULL, NULL, 0, 1), ($1, 'folder', 'f1', 'workspace', 'w1', 0, 1)`,
				[fx.tenant],
			);
			for (const [type, id] of [
				["workspace", "w1"],
				["folder", "f1"],
			])
				await fx.q(
					`INSERT INTO "${fx.schema}"."${type}"(workspace_id,id,version) VALUES ($1,$2,'1')`,
					[fx.tenant, id],
				);
			expect(
				await check("confirm", () =>
					fx.operations.confirmCorruption(fx.tenant, {
						kind: "heights",
						start: ref("folder", "f1"),
					}),
				),
			).toMatchObject({ status: "quarantined" });
			await refusal(fx.as("alice").releaseQuarantine({ idempotencyKey: "rel" }), "corrupt");
			// Pass 1 rewrites the stale cache (a changed pass ⇒ pass 2); pass 2 is clean.
			expect(await check("repair-1", () => fx.as("alice").repairHeights())).toEqual({
				status: "repairing",
			});
			expect(await check("repair-2", () => fx.as("alice").repairHeights())).toEqual({
				status: "repaired",
			});
			const released = await check("release", () =>
				fx.as("alice").releaseQuarantine({ idempotencyKey: "rel" }),
			);
			expect(released).toMatchObject({ status: "released", state: "active" });
			const releasedHeader = await fx.admission();
			await refusal(
				fx.as("alice").activate({ idempotencyKey: "after-release" }),
				"lifecycle_mismatch",
			);
			expect(await fx.admission()).toEqual(releasedHeader);
			expect(
				((await fx.receipts()) as Record<string, unknown>[]).map((row) => row.result_kind),
			).toEqual(["enrolled", "activated", "activated", "released_active"]);
			const next = await fx.deployment("epoch-2");
			const operations = postgresHierarchyControlOperations(next.control);
			expect(
				await check("rotate", async () => operations?.rotateAuthorityEpoch(fx.tenant)),
			).toMatchObject({
				status: "rotated",
			});
			expect(await fx.admission()).toMatchObject({ state: "building", authority_epoch: "epoch-2" });
			expect(await fx.receipts()).toHaveLength(4);
			await refusal(fx.as("alice").activate({ idempotencyKey: "x" }), "epoch_mismatch");
		} finally {
			await fx.close();
		}
	},
	120_000,
);

postgresTest(
	"J and verifier progress storage: immutable J, constraints, A-restrictive references, shape",
	async () => {
		const fx = await setup();
		try {
			await fx.activateTenant();
			await expect(
				fx.q(`UPDATE ${fx.tables.controlReceipt} SET result_kind = 'enrolled'`).execute(),
			).rejects.toThrow("rolebook control receipts are immutable");
			await expect(
				fx
					.q(
						`INSERT INTO ${fx.tables.controlReceipt} (tenant_id, idempotency_key, operation, actor_digest, request_digest,
  authority_epoch, lifecycle_generation, result_kind, result_digest, created_at)
VALUES ($1, 'bad', 'enroll', 'sha256:x', 'sha256:x', 'e', 1, 'activated', 'sha256:x', now())`,
						[fx.tenant],
					)
					.execute(),
			).rejects.toThrow();
			await expect(
				fx
					.q(
						`INSERT INTO ${fx.tables.verifierProgress} (tenant_id, authority_epoch, lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, h_revision, clean)
VALUES ($1, 'e', 1, 18, NULL, NULL, false, 1, false)`,
						[fx.tenant],
					)
					.execute(),
			).rejects.toThrow();
			await expect(
				fx
					.q(
						`INSERT INTO ${fx.tables.verifierProgress} (tenant_id, authority_epoch, lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, h_revision, clean)
VALUES ($1, 'e', 1, 1, 'folder', NULL, false, 1, false)`,
						[fx.tenant],
					)
					.execute(),
			).rejects.toThrow();
			await expect(
				fx
					.q(
						`INSERT INTO ${fx.tables.verifierProgress} (tenant_id, authority_epoch, lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, h_revision, clean)
VALUES ('no-such-tenant', 'e', 1, 1, NULL, NULL, false, 1, false)`,
					)
					.execute(),
			).rejects.toThrow();
			const columns = await fx.q(
				`SELECT table_name, column_name, data_type FROM information_schema.columns
WHERE table_schema = $1 AND table_name IN ($2, $3) ORDER BY table_name, ordinal_position`,
				[fx.schema, fx.tables.names.controlReceipt, fx.tables.names.verifierProgress],
			);
			expect(
				(columns as Record<string, unknown>[]).map(
					(row) => `${row.table_name}.${row.column_name}:${row.data_type}`,
				),
			).toEqual([
				`${fx.tables.names.controlReceipt}.tenant_id:text`,
				`${fx.tables.names.controlReceipt}.idempotency_key:text`,
				`${fx.tables.names.controlReceipt}.operation:text`,
				`${fx.tables.names.controlReceipt}.actor_digest:text`,
				`${fx.tables.names.controlReceipt}.request_digest:text`,
				`${fx.tables.names.controlReceipt}.authority_epoch:text`,
				`${fx.tables.names.controlReceipt}.lifecycle_generation:bigint`,
				`${fx.tables.names.controlReceipt}.result_kind:text`,
				`${fx.tables.names.controlReceipt}.result_digest:text`,
				`${fx.tables.names.controlReceipt}.created_at:timestamp with time zone`,
				`${fx.tables.names.verifierProgress}.tenant_id:text`,
				`${fx.tables.names.verifierProgress}.authority_epoch:text`,
				`${fx.tables.names.verifierProgress}.lifecycle_generation:bigint`,
				`${fx.tables.names.verifierProgress}.pass:integer`,
				`${fx.tables.names.verifierProgress}.cursor_resource_type:text`,
				`${fx.tables.names.verifierProgress}.cursor_resource_id:text`,
				`${fx.tables.names.verifierProgress}.changed_in_pass:boolean`,
				`${fx.tables.names.verifierProgress}.h_revision:bigint`,
				`${fx.tables.names.verifierProgress}.clean:boolean`,
			]);
			// The explicit J cleanup primitive (session I/O only) deletes exactly the tenant's rows.
			await withSerializableRetry(fx.executor, (tx) =>
				postgresControlSession(tx, fx.tables, "text").deleteControlReceipts(fx.tenant),
			);
			expect(await fx.receipts()).toEqual([]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"construction proofs (1)–(5): lookalike issuers and foreign inputs fail before actor entry; one shared capture; no package export",
	async () => {
		const fx = await setup();
		try {
			const other = await fx.deployment(EPOCH, "folder");
			expect(() => createPostgresHierarchyControl(other.options)).toThrow(
				"Hierarchy read configurations must agree with the command facade",
			);
			const options = fx.primary.options as Record<string, unknown>;
			for (const override of [
				{ authorityEpoch: "epoch-other" },
				{ configurationGeneration: "config-2#cmd-0" },
				{ bootstrap: {} },
			])
				expect(() => createPostgresHierarchyControl({ ...options, ...override } as never)).toThrow(
					TypeError,
				);
			expect(isPostgresHierarchyControl(fx.control)).toBe(true);
			// (3) the delegated command facade was built from the SAME capture object.
			const authority = postgresHierarchyControlAuthorityOf(fx.control);
			const commands = postgresHierarchyControlCommandsOf(fx.control);
			if (!authority || !commands) throw new Error("missing capture");
			expect(postgresHierarchyAuthorityOf(commands)).toBe(authority);
			const backend = authority.backendFor({} as never);
			expect(backend.issuer).toBe(authority.commandIssuer);
			expect(backend.issuer.fences).toBe(authority.commandIssuer.fences);
			expect(authority.bootstrap as unknown).toBe(options.bootstrap);
			// (4) no P lock in a successful action is asserted by the trace tests; no second clock:
			// J.created_at equals the one transaction instant (canonical millisecond UTC).
			await fx.activateTenant();
			const created = await fx.q(
				`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM ${fx.tables.controlReceipt}`,
			);
			for (const row of created as Record<string, unknown>[])
				expect(String(row.at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
			// (5) the held factories are package-root inaccessible (the root exports only the guarded
			// sharing.inheritance/1 wrapper); the actor facade exposes no fixture/operator route.
			const root = packageRoot as Record<string, unknown>;
			expect(typeof root.createPostgresHierarchyControl).toBe("function");
			expect(root.createPostgresHierarchyControl).not.toBe(createPostgresHierarchyControl);
			for (const name of [
				"createPostgresHierarchyCommands",
				"createPostgresHierarchyStore",
				"capturePostgresHierarchyAuthority",
				"postgresHierarchyControlOperations",
			])
				expect({ name, exported: name in (packageRoot as Record<string, unknown>) }).toEqual({
					name,
					exported: false,
				});
			expect(Object.keys(fx.control).sort()).toEqual(["configuration", "forTenant"]);
			expect(Object.keys(fx.as("alice")).sort()).toEqual([
				"activate",
				"adoptBatch",
				"enroll",
				"enrollForAdoption",
				"previewPublishReadmission",
				"releaseQuarantine",
				"repairHeights",
				"structure",
			]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

// ---------------------------------------------------------------------------------------------
// C1 completion: PG owning twins of the SQLite cases. Authored for
// the root-scheduled PG slot; never executed by the builder.
// ---------------------------------------------------------------------------------------------

postgresTest(
	"§A malformed persisted J (isolated test-owned shadow relation) is closed malformed, never a miss or a replay",
	async () => {
		const fx = await setup();
		try {
			await fx.activateTenant();
			// TEST-OWNED shadow J relation in the fixture's own schema: production J columns with no
			// PK/CHECK/trigger. The production J table's enforcement is never altered.
			// The logical (profile-form, unquoted `schema.name`) shadow identity; SQL quotes it itself.
			const shadowName = `${fx.schema}.c1_test_shadow_control_receipt`;
			const shadow = quoteIdentifier(shadowName);
			await fx.q(`CREATE TABLE ${shadow} (tenant_id text, idempotency_key text, operation text, actor_digest text,
  request_digest text, authority_epoch text, lifecycle_generation text, result_kind text, result_digest text,
  created_at timestamptz)`);
			const shadowTables = Object.freeze({ ...fx.tables, controlReceipt: shadowName });
			const copy = (key: string, overrides: Record<string, unknown>) =>
				fx.q(
					`INSERT INTO ${shadow} SELECT tenant_id, $1, COALESCE($2, operation), COALESCE($3, actor_digest),
  COALESCE($4, request_digest), COALESCE($5, authority_epoch), COALESCE($6, lifecycle_generation::text),
  COALESCE($7, result_kind), COALESCE($8, result_digest), created_at
FROM ${fx.tables.controlReceipt} WHERE idempotency_key = 'activate-1'`,
					[
						key,
						overrides.operation ?? null,
						overrides.actor_digest ?? null,
						overrides.request_digest ?? null,
						overrides.authority_epoch ?? null,
						overrides.lifecycle_generation ?? null,
						overrides.result_kind ?? null,
						overrides.result_digest ?? null,
					],
				);
			const read = (key: string) =>
				withSerializableRetry(fx.executor, (tx) =>
					postgresControlSession(tx, shadowTables, "text").readControlReceipt(fx.tenant, key),
				);
			await copy("valid", {});
			expect(await read("valid")).toMatchObject({
				idempotencyKey: "valid",
				operation: "activate",
				resultKind: "activated",
			});
			expect(await read("absent")).toBeUndefined();
			const cases: [string, Record<string, unknown>][] = [
				["actor digest", { actor_digest: "sha256:x" }],
				["request digest uppercase", { request_digest: `sha256:${"A".repeat(64)}` }],
				["result digest", { result_digest: "md5:abc" }],
				["operation", { operation: "rotate" }],
				["result kind", { result_kind: "released" }],
				["lifecycle zero", { lifecycle_generation: "0" }],
				["lifecycle text", { lifecycle_generation: "abc" }],
				["epoch empty", { authority_epoch: "" }],
			];
			for (const [name, overrides] of cases) {
				await copy(name, overrides);
				expect({ name, read: await read(name) }).toEqual({ name, read: "malformed" });
			}
			await copy("dup", {});
			await copy("dup", {});
			expect(await read("dup")).toBe("malformed");
			// The production J relation's enforcement is untouched.
			await expect(
				fx.q(`UPDATE ${fx.tables.controlReceipt} SET result_kind = 'enrolled'`).execute(),
			).rejects.toThrow("rolebook control receipts are immutable");
		} finally {
			await fx.close();
		}
	},
	25_000,
);

postgresTest(
	"§B Q3: J history is preserved across readmit, release and rotation; progress is removed on each reset",
	async () => {
		const fx = await setup();
		try {
			await fx.activateTenant();
			const jRows = async () =>
				(await fx.q(
					`SELECT idempotency_key, operation, actor_digest, request_digest, authority_epoch,
  lifecycle_generation::text AS lifecycle, result_kind, result_digest, created_at::text AS created
FROM ${fx.tables.controlReceipt} WHERE tenant_id = $1 ORDER BY idempotency_key`,
					[fx.tenant],
				)) as Record<string, unknown>[];
			const progress = async () =>
				(
					await fx.q(`SELECT 1 FROM ${fx.tables.verifierProgress} WHERE tenant_id = $1`, [
						fx.tenant,
					])
				).length;
			const seedProgress = async () => {
				const admission = await fx.admission();
				await fx.q(
					`INSERT INTO ${fx.tables.verifierProgress} (tenant_id, authority_epoch, lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, h_revision, clean)
SELECT $1, $2, $3::bigint, 2, 'folder', 'f0', true, revision, false FROM ${fx.tables.hierarchyTenant} WHERE tenant_id = $1`,
					[fx.tenant, admission?.authority_epoch, admission?.lifecycle],
				);
				expect(await progress()).toBe(1);
			};
			const kept = async (before: Record<string, unknown>[], added: number) => {
				const after = await jRows();
				const byKey = new Map(after.map((row) => [row.idempotency_key, row]));
				for (const row of before) expect(byKey.get(row.idempotency_key)).toEqual(row);
				expect(after).toHaveLength(before.length + added);
			};
			let before = await jRows();
			await seedProgress();
			await publish(fx.store, policy2);
			expect(await fx.as("alice").activate({ idempotencyKey: "readmit" })).toEqual({
				status: "inventory_incomplete",
			});
			expect(await progress()).toBe(0);
			expect(await fx.admission()).toMatchObject({ receipt_digest: null });
			await kept(before, 0);
			expect(await fx.operations.runInventoryBatch(fx.tenant)).toEqual({ status: "complete" });
			expect(await fx.as("alice").activate({ idempotencyKey: "activate-2" })).toMatchObject({
				status: "activated",
			});
			await fx.q(
				`INSERT INTO ${fx.tables.link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES ($1, 'workspace', 'w1', NULL, NULL, 0, 1), ($1, 'folder', 'f1', 'workspace', 'w1', 0, 1)`,
				[fx.tenant],
			);
			for (const [type, id] of [
				["workspace", "w1"],
				["folder", "f1"],
			])
				await fx.q(
					`INSERT INTO "${fx.schema}"."${type}"(workspace_id,id,version) VALUES ($1,$2,'1')`,
					[fx.tenant, id],
				);
			expect(
				await fx.operations.confirmCorruption(fx.tenant, {
					kind: "heights",
					start: ref("folder", "f1"),
				}),
			).toMatchObject({ status: "quarantined" });
			before = await jRows();
			expect(await fx.as("alice").repairHeights()).toEqual({ status: "repairing" });
			expect(await fx.as("alice").repairHeights()).toEqual({ status: "repaired" });
			expect(await fx.as("alice").releaseQuarantine({ idempotencyKey: "release" })).toMatchObject({
				status: "released",
			});
			expect(await progress()).toBe(0);
			await kept(before, 1);
			before = await jRows();
			await seedProgress();
			const next = await fx.deployment("epoch-2");
			expect(
				await postgresHierarchyControlOperations(next.control)?.rotateAuthorityEpoch(fx.tenant),
			).toMatchObject({ status: "rotated" });
			expect(await progress()).toBe(0);
			await kept(before, 0);
			expect(new Set((await jRows()).map((row) => row.authority_epoch))).toEqual(new Set([EPOCH]));
		} finally {
			await fx.close();
		}
	},
	25_000,
);

postgresTest(
	"§C Q4: enrolledTypes are the canonical captured command types, immutable across readmit/rotation; inheriting is derived",
	async () => {
		const fx = await setup();
		try {
			const enrolled = async () =>
				(
					await fx.q(`SELECT enrolled_types FROM ${fx.tables.admission} WHERE tenant_id = $1`, [
						fx.tenant,
					])
				)[0];
			const canonical = '["document","folder","workspace"]';
			expect(await fx.as("alice").enroll({ idempotencyKey: "e" })).toMatchObject({
				status: "enrolled",
			});
			expect(String((await enrolled())?.enrolled_types)).toBe(canonical);
			expect(await fx.operations.runInventoryBatch(fx.tenant)).toEqual({ status: "complete" });
			expect(await fx.as("alice").activate({ idempotencyKey: "a" })).toMatchObject({
				status: "activated",
			});
			expect(String((await fx.admission())?.inheriting_types)).toBe(canonical);
			await publish(fx.store, policy2);
			expect(await fx.as("alice").activate({ idempotencyKey: "r" })).toEqual({
				status: "inventory_incomplete",
			});
			expect(String((await fx.admission())?.inheriting_types)).toBe("[]");
			expect(String((await enrolled())?.enrolled_types)).toBe(canonical);
			const next = await fx.deployment("epoch-2");
			expect(
				await postgresHierarchyControlOperations(next.control)?.rotateAuthorityEpoch(fx.tenant),
			).toMatchObject({ status: "rotated" });
			expect(String((await enrolled())?.enrolled_types)).toBe(canonical);
		} finally {
			await fx.close();
		}
	},
	25_000,
);

postgresTest(
	"§D Q5: the bootstrap singleton proof — 0/1/2 rows, malformed id, relation/column mismatch, replacement — rolls back fully",
	async () => {
		const fx = await setup();
		try {
			const admin = `"${fx.schema}".tenant_admin`;
			const untouched = async () => {
				expect(await fx.admission()).toBeUndefined();
				expect((await fx.barrier())?.mark ?? null).toBeNull();
				expect(await fx.receipts()).toEqual([]);
				expect(await fx.q(`SELECT 1 FROM ${fx.tables.hierarchyTenant}`)).toHaveLength(0);
				expect(await fx.header()).toEqual([{ state: "unbound", codec: null }]);
			};
			await fx.q(`DELETE FROM ${admin}`);
			await refusal(fx.as("alice").enroll({ idempotencyKey: "k0" }), "corrupt");
			await untouched();
			await fx.q(
				`INSERT INTO ${admin} (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1'), ($1, 'admin2', 'v1', '1')`,
				[fx.tenant],
			);
			await refusal(fx.as("alice").enroll({ idempotencyKey: "k2" }), "corrupt");
			await untouched();
			await fx.q(`DELETE FROM ${admin}`);
			await fx.q(
				`INSERT INTO ${admin} (workspace_id, id, version, incarnation) VALUES ($1, $2, 'v1', '1')`,
				[fx.tenant, "x".repeat(129)],
			);
			await refusal(fx.as("alice").enroll({ idempotencyKey: "km" }), "corrupt");
			await untouched();
			await fx.q(`DELETE FROM ${admin}`);
			await fx.q(
				`INSERT INTO ${admin} (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '')`,
				[fx.tenant],
			);
			await refusal(fx.as("alice").enroll({ idempotencyKey: "ki" }), "corrupt");
			await untouched();
			await fx.q(`UPDATE ${admin} SET incarnation = '1'`);
			await fx.q(`ALTER TABLE ${admin} RENAME COLUMN id TO renamed_id`);
			await refusal(fx.as("alice").enroll({ idempotencyKey: "kc" }), "profile_mismatch");
			await untouched();
			await fx.q(`ALTER TABLE ${admin} RENAME COLUMN renamed_id TO id`);
			await fx.q(`ALTER TABLE ${admin} RENAME TO tenant_admin_moved`);
			await refusal(fx.as("alice").enroll({ idempotencyKey: "kr" }), "profile_mismatch");
			await untouched();
			await fx.q(`ALTER TABLE "${fx.schema}".tenant_admin_moved RENAME TO tenant_admin`);
			await fx.q(`UPDATE ${admin} SET incarnation = '7'`);
			expect(await fx.as("alice").enroll({ idempotencyKey: "k1" })).toMatchObject({
				status: "enrolled",
			});
			expect(
				(
					await fx.q(
						`SELECT bootstrap_type, bootstrap_id, bootstrap_incarnation FROM ${fx.tables.admission} WHERE tenant_id = $1`,
						[fx.tenant],
					)
				)[0],
			).toEqual({
				bootstrap_type: "tenant_admin",
				bootstrap_id: "admin",
				bootstrap_incarnation: "7",
			});
			expect(await fx.operations.runInventoryBatch(fx.tenant)).toEqual({ status: "complete" });
			await fx.q(`UPDATE ${admin} SET incarnation = '8'`);
			await refusal(fx.as("alice").activate({ idempotencyKey: "a" }), "corrupt");
			expect(await fx.admission()).toMatchObject({ state: "building", receipt_digest: null });
			expect(
				((await fx.receipts()) as Record<string, unknown>[]).map((row) => row.operation),
			).toEqual(["enroll"]);
		} finally {
			await fx.close();
		}
	},
	25_000,
);

// ---------------------------------------------------------------------------------------------
// C1 §E: first-party read-detector confirmation, PG twin of the SQLite
// owning cases. Authored for the root-scheduled PG slot; never executed by the builder.
// ---------------------------------------------------------------------------------------------

/**
 * `productionRegistration`: NO test capture is registered (no sentinel/accessor/delegate), so the
 * facade's own `registerInheritedCorruptionConfirmation(..., confirmRead)` loop is the only
 * registration for these adapters.
 */
async function prepareConfirmation({ productionRegistration = false } = {}) {
	const capture = errorReferenceCapture();
	const fx = await setup(productionRegistration ? {} : { errorCapture: capture });
	await fx.activateTenant();
	// Amendment (positive read control): w1 carries alice's PRE-EXISTING fixture assignment
	// `space_admin@workspace:w1` (workspace:*); both roots are created HERE through the public command
	// path, and each creation must report the applied result.
	for (const id of ["w1", "w8"])
		expect(
			await fx.as("alice").structure.create({
				resource: ref("workspace", id),
				parent: null,
				occurredAt: new Date(),
				createResource: async (tx) => {
					await tx.query(
						`INSERT INTO "${fx.schema}".workspace (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
						[fx.tenant, id],
					);
					return "applied";
				},
			}),
		).toMatchObject({ status: "applied" });
	const sharing = (
		fx.primary.options as unknown as { sharing: { forTenant: (scope: unknown) => any } }
	).sharing;
	const readW1 = () =>
		sharing
			.forTenant({ tenantId: fx.tenant, actor: user("alice") })
			.authorize({ resource: { type: "workspace", id: "w1" }, action: "read" });
	/** Guard: the probed target is exactly the command-created ROOT link `workspace:w1`. */
	const expectRootW1 = async () =>
		expect(
			await fx.q(
				`SELECT resource_type, resource_id, parent_type, parent_id FROM ${fx.tables.link} WHERE tenant_id = $1 AND resource_id = 'w1'`,
				[fx.tenant],
			),
		).toEqual([
			{ resource_type: "workspace", resource_id: "w1", parent_type: null, parent_id: null },
		]);
	await expectRootW1();
	/** A structural defect the constraints allow: w1 under w8 (workspace→workspace is no edge). */
	const breakLink = async () => {
		await expectRootW1();
		await fx.q(
			`UPDATE ${fx.tables.link} SET parent_type = 'workspace', parent_id = 'w8' WHERE tenant_id = $1 AND resource_id = 'w1'`,
			[fx.tenant],
		);
	};
	const fixLink = () =>
		fx.q(
			`UPDATE ${fx.tables.link} SET parent_type = NULL, parent_id = NULL WHERE tenant_id = $1 AND resource_id = 'w1'`,
			[fx.tenant],
		);
	const mark = () => fx.trace.statements.length;
	/** Per-client transaction segments (BEGIN … COMMIT/ROLLBACK) since `at`, in start order. */
	const segments = (at: number) => {
		const open = new Map<number, { begin: string; end: string; body: string[]; from: number }>();
		const out: { begin: string; end: string; body: string[]; from: number }[] = [];
		for (const [index, { text, client }] of fx.trace.statements.slice(at).entries()) {
			const sql = text.trim();
			if (sql.startsWith("BEGIN")) open.set(client, { begin: sql, end: "", body: [], from: index });
			else if (sql === "COMMIT" || sql === "ROLLBACK") {
				const current = open.get(client);
				if (current) out.push({ ...current, end: sql });
				open.delete(client);
			} else open.get(client)?.body.push(sql);
		}
		return out.sort((a, b) => a.from - b.from);
	};
	// Exact production SQL evidence: relations appear quoted (`quoteIdentifier`), never bare.
	const barrierX = (sql: string) =>
		sql.startsWith(`UPDATE ${quoteIdentifier(fx.tables.barrier)} SET revision = revision + 1`);
	const chainRead = (sql: string) =>
		/^WITH RECURSIVE/i.test(sql) && sql.includes(`FROM ${quoteIdentifier(fx.tables.link)} `);
	const confirmations = (at: number) =>
		segments(at).filter((segment) => segment.body.some(barrierX) && !segment.body.some(chainRead));
	/** Runs `act` (admin connection) at the failing read's own ROLLBACK, before any confirmation. */
	const atReadRollback = (act: () => Promise<unknown>) => {
		let sawChain = false;
		fx.trace.hook = async (text) => {
			const sql = text.trim();
			if (chainRead(sql)) sawChain = true;
			else if (sawChain && sql === "ROLLBACK") {
				fx.trace.hook = undefined;
				await act();
			}
		};
	};
	/**
	 * One outward call: the sentinel is reset first; exactly one confirmer callback saw a tagged
	 * error, and the caught rejection IS that object (reference identity, not stack text).
	 */
	const sameError = async (call: () => Promise<unknown>) => {
		capture.reset();
		const caught = await rejected(call());
		expect(capture.saved()).toHaveLength(1);
		expect(caught).toBe(capture.saved()[0]);
		return caught;
	};
	return {
		fx,
		capture,
		sameError,
		readW1,
		breakLink,
		fixLink,
		mark,
		segments,
		confirmations,
		chainRead,
		barrierX,
		atReadRollback,
	};
}

const rejected = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error("expected a refusal");
		},
		(error: unknown) => error,
	);

postgresTest(
	"§E a normal enrolled read succeeds and allocates no confirmation transaction",
	async () => {
		const { fx, readW1, mark, confirmations } = await prepareConfirmation();
		try {
			const at = mark();
			expect(await readW1()).toMatchObject({ allowed: true });
			expect(confirmations(at)).toEqual([]);
			expect(await fx.admission()).toMatchObject({ state: "active" });
		} finally {
			await fx.close();
		}
	},
	25_000,
);

postgresTest(
	"§E a repeated structural finding quarantines in a FRESH transaction after the read's transaction closed; the read keeps its corrupt error",
	async () => {
		const { fx, sameError, readW1, breakLink, mark, segments, confirmations, chainRead } =
			await prepareConfirmation();
		try {
			await breakLink();
			const at = mark();
			const error = await sameError(readW1);
			expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			const read = segments(at).filter((segment) => segment.body.some(chainRead));
			const confirm = confirmations(at);
			expect(read.map((segment) => segment.end)).toEqual(["ROLLBACK"]);
			expect(confirm.map((segment) => segment.end)).toEqual(["COMMIT"]);
			// The confirmation segment starts only after the read segment's ROLLBACK was issued.
			const rollbackAt = fx.trace.statements
				.slice(at)
				.findIndex(
					(entry, index) => index > (read[0]?.from ?? 0) && entry.text.trim() === "ROLLBACK",
				);
			expect(confirm[0]?.from ?? -1).toBeGreaterThan(rollbackAt);
			expect(await fx.admission()).toMatchObject({
				state: "quarantined",
				resumes_state: "active",
				quarantine_reason: "edge_not_allowed",
			});
			await refusal(readW1(), "quarantined");
		} finally {
			await fx.close();
		}
	},
	25_000,
);

postgresTest(
	"§E a transient first finding (clean in the fresh transaction) never quarantines",
	async () => {
		const { fx, sameError, readW1, breakLink, fixLink, mark, confirmations, atReadRollback } =
			await prepareConfirmation();
		try {
			await breakLink();
			atReadRollback(fixLink);
			const at = mark();
			expect(await sameError(readW1)).toMatchObject({ reason: "corrupt" });
			expect(confirmations(at)).toHaveLength(1);
			expect(await fx.admission()).toMatchObject({ state: "active", quarantine_reason: null });
			expect(await readW1()).toMatchObject({ allowed: true });
		} finally {
			await fx.close();
		}
	},
	25_000,
);

postgresTest(
	"§E a confirmation failure is swallowed: the read still rejects with its own corrupt error",
	async () => {
		const { fx, sameError, readW1, breakLink, mark, segments, barrierX, atReadRollback } =
			await prepareConfirmation();
		try {
			await breakLink();
			atReadRollback(() =>
				fx.q(
					`UPDATE ${fx.tables.admission} SET authority_epoch = 'epoch-other' WHERE tenant_id = $1`,
					[fx.tenant],
				),
			);
			const at = mark();
			expect(await sameError(readW1)).toMatchObject({ reason: "corrupt" });
			expect(
				segments(at)
					.filter((segment) => segment.body.some(barrierX))
					.map((segment) => segment.end),
			).toEqual(["ROLLBACK"]);
			expect(await fx.admission()).toMatchObject({
				state: "active",
				authority_epoch: "epoch-other",
			});
		} finally {
			await fx.close();
		}
	},
	25_000,
);

postgresTest(
	"§E a non-structural reason never confirms; a nested command read uses only the command runner's own confirmation; no public route",
	async () => {
		const { fx, readW1, mark, confirmations } = await prepareConfirmation();
		try {
			await publish(fx.store, policy2);
			const at = mark();
			await refusal(readW1(), "policy_incompatible");
			expect(confirmations(at)).toEqual([]);
			expect(Object.keys(fx.as("alice")).sort()).toEqual([
				"activate",
				"adoptBatch",
				"enroll",
				"enrollForAdoption",
				"previewPublishReadmission",
				"releaseQuarantine",
				"repairHeights",
				"structure",
			]);
			for (const name of [
				"confirmAfterInheritedCorruption",
				"registerInheritedCorruptionConfirmation",
			])
				expect({ name, exported: name in (packageRoot as Record<string, unknown>) }).toEqual({
					name,
					exported: false,
				});
		} finally {
			await fx.close();
		}
		const second = await prepareConfirmation();
		try {
			await second.breakLink();
			const at = second.mark();
			await rejected(
				second.fx.as("alice").structure.delete({
					resource: ref("workspace", "w1"),
					expectedResourceVersion: "v1",
					expectedSharingRevision: "1",
					idempotencyKey: "del",
					idempotencyFingerprint: "del",
					occurredAt: new Date(),
					deleteResource: async () => "applied",
				}),
			);
			expect(
				second
					.segments(at)
					.filter((segment) => segment.body.some(second.barrierX))
					.map((segment) => segment.end),
			).toEqual(["COMMIT"]);
			expect(await second.fx.admission()).toMatchObject({ state: "quarantined" });
		} finally {
			await second.fx.close();
		}
	},
	25_000,
);

// ---------------------------------------------------------------------------------------------
// C1 RC1–RC3: PG owning twins of the SQLite
// all-driver cases. Authored for a root-scheduled PG slot; never executed by the builder.
// ---------------------------------------------------------------------------------------------

async function prepareReadOrigin(options: { productionRegistration?: boolean } = {}) {
	const base = await prepareConfirmation(options);
	const { fx } = base;
	const link = fx.tables.link;
	const removeLink = (id: string) =>
		fx.q(`DELETE FROM ${link} WHERE tenant_id = $1 AND resource_id = $2`, [fx.tenant, id]);
	const insertRootLink = (id: string) =>
		fx.q(
			`INSERT INTO ${link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES ($1, 'workspace', $2, NULL, NULL, 0, 1)`,
			[fx.tenant, id],
		);
	const removeResource = (id: string) =>
		fx.q(`DELETE FROM "${fx.schema}".workspace WHERE workspace_id = $1 AND id = $2`, [
			fx.tenant,
			id,
		]);
	const resourceRowOf = (id: string) =>
		fx.q(`SELECT id FROM "${fx.schema}".workspace WHERE workspace_id = $1 AND id = $2`, [
			fx.tenant,
			id,
		]);
	const linkRow = (id: string) =>
		fx.q(`SELECT parent_id FROM ${link} WHERE tenant_id = $1 AND resource_id = $2`, [
			fx.tenant,
			id,
		]);
	const reads = (at: number) => base.segments(at).filter((s) => s.body.some(base.chainRead));
	const expectSettledThenConfirmed = (at: number, end: "COMMIT" | "ROLLBACK") => {
		const read = reads(at);
		const confirm = base.confirmations(at);
		expect(read.map((s) => s.end)).toEqual(["ROLLBACK"]);
		expect(confirm.map((s) => s.end)).toEqual([end]);
		expect(confirm[0]?.from ?? -1).toBeGreaterThan(read[0]?.from ?? Number.MAX_SAFE_INTEGER);
	};
	/** The ORIGINAL first-read error of ONE outward call, by reference identity; typed corrupt. */
	const original = async (call: () => Promise<unknown>) => {
		const error = await base.sameError(call);
		expect(error).toBeInstanceOf(HierarchyUnavailableError);
		expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
		return error;
	};
	return {
		...base,
		removeLink,
		insertRootLink,
		removeResource,
		resourceRowOf,
		linkRow,
		expectSettledThenConfirmed,
		original,
	};
}

postgresTest(
	"RC1 read-walk repeated: physical row kept, link still absent ⇒ quarantined only by the fresh confirmation",
	async () => {
		const f = await prepareReadOrigin();
		try {
			await f.removeLink("w1");
			const at = f.mark();
			await f.original(f.readW1);
			f.expectSettledThenConfirmed(at, "COMMIT");
			expect(await f.fx.admission()).toMatchObject({
				state: "quarantined",
				quarantine_reason: "missing_row",
			});
		} finally {
			await f.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 production registration (no sentinel/accessor/delegate): a repeated read-walk confirms through the facade's own registration ⇒ quarantined missing_row",
	async () => {
		const f = await prepareReadOrigin({ productionRegistration: true });
		try {
			await f.removeLink("w1");
			const at = f.mark();
			const error = await rejected(f.readW1());
			expect(error).toBeInstanceOf(HierarchyUnavailableError);
			expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			// One outer read ROLLBACK, then ONE later fresh confirmation COMMIT.
			f.expectSettledThenConfirmed(at, "COMMIT");
			expect(await f.fx.admission()).toMatchObject({
				state: "quarantined",
				quarantine_reason: "missing_row",
			});
			// The unregistered test capture never ran.
			expect(f.capture.saved()).toEqual([]);
			expect(f.capture.outcomes()).toEqual([]);
		} finally {
			await f.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 read-walk transient: the link restored before confirmation ⇒ not_corrupt, no quarantine",
	async () => {
		const f = await prepareReadOrigin();
		try {
			await f.removeLink("w1");
			f.atReadRollback(() => f.insertRootLink("w1"));
			const at = f.mark();
			await f.original(f.readW1);
			f.expectSettledThenConfirmed(at, "ROLLBACK");
			expect(await f.fx.admission()).toMatchObject({ state: "active", quarantine_reason: null });
		} finally {
			await f.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 read-walk transient: removal makes it both-absent ⇒ not_corrupt, no quarantine",
	async () => {
		const f = await prepareReadOrigin();
		try {
			await f.removeLink("w1");
			f.atReadRollback(() => f.removeResource("w1"));
			const at = f.mark();
			await f.original(f.readW1);
			f.expectSettledThenConfirmed(at, "ROLLBACK");
			expect(await f.fx.admission()).toMatchObject({ state: "active", quarantine_reason: null });
		} finally {
			await f.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 read-walk transient: link restored and physical row removed (link-present/physical-absent) ⇒ not_corrupt, no quarantine",
	async () => {
		const f = await prepareReadOrigin();
		try {
			const { fx } = f;
			// Schema precondition (FK viability, read from the catalog, never altered): every FK that
			// references the test-owned application table cascades on delete, no trigger guards its
			// DELETE, and the hierarchy link relation has no FK to it.
			const resourceTable = `"${fx.schema}".workspace`;
			expect(
				await fx.q(
					`SELECT DISTINCT confdeltype::text AS on_delete FROM pg_constraint WHERE contype = 'f' AND confrelid = $1::regclass`,
					[resourceTable],
				),
			).toEqual([{ on_delete: "c" }]);
			expect(
				await fx.q(
					`SELECT tgname FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal`,
					[resourceTable],
				),
			).toEqual([]);
			expect(
				await fx.q(
					`SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = $1::regclass AND confrelid = $2::regclass`,
					[fx.tables.link, resourceTable],
				),
			).toEqual([]);
			// Original read-origin predicate while the physical row EXISTS: w1's link absent.
			await f.removeLink("w1");
			expect(await f.resourceRowOf("w1")).toEqual([{ id: "w1" }]);
			// At the failing read's own ROLLBACK (all constraints enforced): restore the root link, then
			// delete the application row (its sharing dependants cascade; the link has no FK to it).
			f.atReadRollback(async () => {
				await f.insertRootLink("w1");
				await f.removeResource("w1");
			});
			const at = f.mark();
			// The public read's own typed corrupt result, by exact reference identity.
			await f.original(f.readW1);
			f.expectSettledThenConfirmed(at, "ROLLBACK");
			// The one fresh same-facade confirmation found NO repeat.
			expect(f.capture.outcomes()).toEqual([{ result: { status: "not_corrupt" } }]);
			expect(await fx.admission()).toMatchObject({ state: "active", quarantine_reason: null });
			// The constructed state: link present (root), physical row absent.
			expect(await f.linkRow("w1")).toEqual([{ parent_id: null }]);
			expect(await f.resourceRowOf("w1")).toEqual([]);
		} finally {
			await f.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 read-chain transient: link and row removed (both absent) ⇒ not_corrupt, no quarantine",
	async () => {
		const both = await prepareReadOrigin();
		try {
			await both.breakLink();
			both.atReadRollback(async () => {
				await both.removeLink("w1");
				await both.removeResource("w1");
			});
			const at = both.mark();
			await both.original(both.readW1);
			both.expectSettledThenConfirmed(at, "ROLLBACK");
			expect(await both.fx.admission()).toMatchObject({ state: "active" });
		} finally {
			await both.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 read-chain changed predicate (edge_not_allowed@w1 becomes edge_not_allowed@w8 on f9's chain) ⇒ not_corrupt",
	async () => {
		const changed = await prepareReadOrigin();
		try {
			const { fx } = changed;
			// TEST-OWNED state: folder f9 (row + link) under w1, w1 (height 1) under w8 ⇒ f9's first
			// chain predicate is (edge_not_allowed, w1).
			await fx.q(
				`INSERT INTO "${fx.schema}".folder (workspace_id, id, version) VALUES ($1, 'f9', 'v1')`,
				[fx.tenant],
			);
			await fx.q(
				`INSERT INTO ${fx.tables.link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES ($1, 'folder', 'f9', 'workspace', 'w1', 0, 1)`,
				[fx.tenant],
			);
			await fx.q(
				`UPDATE ${fx.tables.link} SET parent_type = 'workspace', parent_id = 'w8', subtree_height = 1 WHERE tenant_id = $1 AND resource_id = 'w1'`,
				[fx.tenant],
			);
			// The changed predicate (FK-respecting): f9 under w8 and w8 under the now-root w1 ⇒ the
			// first invalid edge moves from w1 to w8 — a different `(reason, at)` than recorded.
			changed.atReadRollback(async () => {
				await fx.q(
					`UPDATE ${fx.tables.link} SET parent_type = NULL, parent_id = NULL WHERE tenant_id = $1 AND resource_id = 'w1'`,
					[fx.tenant],
				);
				await fx.q(
					`UPDATE ${fx.tables.link} SET parent_type = 'workspace', parent_id = 'w1', subtree_height = 1 WHERE tenant_id = $1 AND resource_id = 'w8'`,
					[fx.tenant],
				);
				await fx.q(
					`UPDATE ${fx.tables.link} SET parent_type = 'workspace', parent_id = 'w8' WHERE tenant_id = $1 AND resource_id = 'f9'`,
					[fx.tenant],
				);
			});
			const sharing = (
				fx.primary.options as unknown as { sharing: { forTenant: (scope: unknown) => any } }
			).sharing;
			const at = changed.mark();
			await changed.original(() =>
				sharing
					.forTenant({ tenantId: fx.tenant, actor: user("alice") })
					.authorize({ resource: { type: "folder", id: "f9" }, action: "read" }),
			);
			changed.expectSettledThenConfirmed(at, "ROLLBACK");
			expect(await fx.admission()).toMatchObject({ state: "active" });
		} finally {
			await changed.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 read-chain repeated (same invalid edge) ⇒ quarantined with the recorded predicate",
	async () => {
		const repeated = await prepareReadOrigin();
		try {
			await repeated.breakLink();
			const at = repeated.mark();
			await repeated.original(repeated.readW1);
			repeated.expectSettledThenConfirmed(at, "COMMIT");
			expect(await repeated.fx.admission()).toMatchObject({
				state: "quarantined",
				quarantine_reason: "edge_not_allowed",
			});
		} finally {
			await repeated.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC1 read-chain undeclared ancestor (graph-valid folder→workspace chain, workspace removed from enrolled_types, folder still enrolled) ⇒ quarantined undeclared_type at the workspace",
	async () => {
		const f = await prepareReadOrigin();
		try {
			const { fx } = f;
			// TEST-OWNED construction (all constraints enforced): folder f9 (physical row + link) under
			// the command-created root w1, whose subtree height becomes 1 ⇒ a graph-valid stored chain.
			await fx.q(
				`INSERT INTO "${fx.schema}".folder (workspace_id, id, version) VALUES ($1, 'f9', 'v1')`,
				[fx.tenant],
			);
			await fx.q(
				`INSERT INTO ${fx.tables.link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES ($1, 'folder', 'f9', 'workspace', 'w1', 0, 1)`,
				[fx.tenant],
			);
			await fx.q(
				`UPDATE ${fx.tables.link} SET subtree_height = 1 WHERE tenant_id = $1 AND resource_id = 'w1'`,
				[fx.tenant],
			);
			const sharing = (
				fx.primary.options as unknown as { sharing: { forTenant: (scope: unknown) => any } }
			).sharing;
			const readF9 = () =>
				sharing
					.forTenant({ tenantId: fx.tenant, actor: user("alice") })
					.authorize({ resource: { type: "folder", id: "f9" }, action: "read" });
			// Discriminating setup facts: target row + link, workspace parent row + root link, and the
			// declared graph edge folder→workspace.
			expect(resources.folder.parent).toBe("workspace");
			expect(
				await fx.q(`SELECT id FROM "${fx.schema}".folder WHERE workspace_id = $1 AND id = 'f9'`, [
					fx.tenant,
				]),
			).toEqual([{ id: "f9" }]);
			expect(
				await fx.q(
					`SELECT resource_type, parent_type, parent_id FROM ${fx.tables.link} WHERE tenant_id = $1 AND resource_id = 'f9'`,
					[fx.tenant],
				),
			).toEqual([{ resource_type: "folder", parent_type: "workspace", parent_id: "w1" }]);
			expect(await f.resourceRowOf("w1")).toEqual([{ id: "w1" }]);
			expect(await f.linkRow("w1")).toEqual([{ parent_id: null }]);
			// With every type still enrolled the stored chain is valid: the SAME public read is not
			// corrupt and allocates no confirmation (rules out missing_row / invalid edge / heights).
			let at = f.mark();
			f.capture.reset();
			await readF9();
			expect(f.confirmations(at)).toEqual([]);
			expect(f.capture.saved()).toEqual([]);
			// Fixture-owned administrative corruption of the persisted admission ONLY: drop the
			// workspace ancestor from enrolled_types; folder stays enrolled; all else preserved.
			const admissionRow = async () =>
				(
					await fx.q(`SELECT * FROM ${fx.tables.admission} WHERE tenant_id = $1`, [fx.tenant])
				)[0] as Record<string, unknown>;
			const before = await admissionRow();
			const enrolled = JSON.parse(String(before.enrolled_types)) as string[];
			expect(enrolled).toContain("folder");
			expect(enrolled).toContain("workspace");
			await fx.q(`UPDATE ${fx.tables.admission} SET enrolled_types = $1 WHERE tenant_id = $2`, [
				JSON.stringify(enrolled.filter((type) => type !== "workspace")),
				fx.tenant,
			]);
			const corrupted = await admissionRow();
			const after = JSON.parse(String(corrupted.enrolled_types)) as string[];
			expect(after).toContain("folder");
			expect(after).not.toContain("workspace");
			expect({ ...corrupted, enrolled_types: null }).toEqual({ ...before, enrolled_types: null });
			expect(corrupted).toMatchObject({ state: "active" });
			// The ordinary public inherited read: original typed corrupt error, by reference identity;
			// read ROLLBACK, then exactly ONE fresh confirmation that re-proves the unchanged
			// (undeclared_type, workspace:w1) predicate and quarantines.
			at = f.mark();
			await f.original(readF9);
			f.expectSettledThenConfirmed(at, "COMMIT");
			expect(f.capture.outcomes()).toMatchObject([{ result: { status: "quarantined" } }]);
			expect(
				await fx.q(
					`SELECT state, resumes_state, quarantine_reason, quarantine_type, quarantine_id FROM ${fx.tables.admission} WHERE tenant_id = $1`,
					[fx.tenant],
				),
			).toEqual([
				{
					state: "quarantined",
					resumes_state: "active",
					quarantine_reason: "undeclared_type",
					quarantine_type: "workspace",
					quarantine_id: "w1",
				},
			]);
			await refusal(readF9(), "quarantined");
		} finally {
			await f.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC2 adapter readAccessBatch with two corrupt candidates: one original error, ONE fresh confirmation after settlement, quarantine",
	async () => {
		const f = await prepareReadOrigin();
		try {
			const { fx } = f;
			await fx.q(
				`UPDATE ${fx.tables.link} SET parent_type = 'workspace', parent_id = 'w8' WHERE tenant_id = $1 AND resource_id = 'w1'`,
				[fx.tenant],
			);
			await fx.q(
				`UPDATE ${fx.tables.link} SET parent_type = 'workspace', parent_id = 'w1' WHERE tenant_id = $1 AND resource_id = 'w8'`,
				[fx.tenant],
			);
			const sharing = (fx.primary.options as unknown as { sharing: object }).sharing;
			const bridge = getVersionedTransactionRuntime(sharing);
			const pointer = await fx.store.readActivePointer();
			const build = bridge.buildFromStoredState({
				tenantId: fx.tenant,
				pointer,
				version: await fx.store.readVersion({ digest: pointer.digest ?? "" }),
				tenantRoles: await fx.store.readTenantRoles({ tenantId: fx.tenant }),
				evaluatedAt: new Date().toISOString(),
			});
			const hierarchy = hierarchyReadRuntime(build.runtime.access);
			const adapter = bridge.definitionResources.workspace?.adapter as unknown as {
				readAccessBatch(input: unknown): Promise<unknown>;
			};
			const at = f.mark();
			await f.original(() =>
				adapter.readAccessBatch({
					tenantId: fx.tenant,
					resourceIds: ["w1", "w8"],
					requiredEligibleSubjects: [user("alice")],
					hierarchy,
				}),
			);
			f.expectSettledThenConfirmed(at, "COMMIT");
			expect(await fx.admission()).toMatchObject({ state: "quarantined" });
		} finally {
			await f.fx.close();
		}
	},
	25_000,
);

postgresTest(
	"RC3 receipt defenses on an isolated shadow J: pairing, bounds and a wrong resultDigest are corrupt, never a replay",
	async () => {
		const fx = await setup();
		try {
			await fx.activateTenant();
			const shadowName = `${fx.schema}.c1_test_shadow_rc3_receipt`;
			const shadow = quoteIdentifier(shadowName);
			await fx.q(`CREATE TABLE ${shadow} (tenant_id text, idempotency_key text, operation text, actor_digest text,
  request_digest text, authority_epoch text, lifecycle_generation text, result_kind text, result_digest text,
  created_at timestamptz)`);
			const shadowTables = Object.freeze({ ...fx.tables, controlReceipt: shadowName });
			const copy = (key: string, overrides: Record<string, unknown>) =>
				fx.q(
					`INSERT INTO ${shadow} SELECT tenant_id, $1, COALESCE($2, operation), actor_digest, request_digest,
  COALESCE($3, authority_epoch), lifecycle_generation::text, COALESCE($4, result_kind), COALESCE($5, result_digest), created_at
FROM ${fx.tables.controlReceipt} WHERE idempotency_key = 'activate-1'`,
					[
						key,
						overrides.operation ?? null,
						overrides.authority_epoch ?? null,
						overrides.result_kind ?? null,
						overrides.result_digest ?? null,
					],
				);
			const decode = (key: string) =>
				withSerializableRetry(fx.executor, (tx) =>
					postgresControlSession(tx, shadowTables, "text").readControlReceipt(fx.tenant, key),
				);
			for (const [name, overrides] of [
				["enroll→activated", { operation: "enroll", result_kind: "activated" }],
				["activate→enrolled", { result_kind: "enrolled" }],
				["release→activated", { operation: "release" }],
				["epoch > 128", { authority_epoch: "e".repeat(129) }],
			] as const) {
				await copy(name, overrides);
				expect({ name, decoded: await decode(name) }).toEqual({ name, decoded: "malformed" });
			}
			const longKey = "k".repeat(129);
			await copy(longKey, {});
			expect(await decode(longKey)).toBe("malformed");
			// The real core replay over the shadow session (same captured backend; test composition).
			const authority = postgresHierarchyControlAuthorityOf(fx.control);
			if (!authority) throw new Error("authority");
			const capture = {
				configuration: authority.configuration,
				authorityEpoch: authority.authorityEpoch,
				configurationGeneration: authority.configurationGeneration,
				families: authority.families,
				policyStoreId: authority.policyStoreId,
			};
			/**
			 * The typed outcome ESCAPES the transaction callback (so the attempt rolls back, B included) and
			 * is unwrapped only OUTSIDE, after settlement.
			 */
			const replay = async (key: string) => {
				try {
					return await withSerializableRetry(fx.executor, async (tx) => {
						const backend = authority.backendFor(tx);
						return await controlActivate(
							{
								controlProfileId: backend.controlProfileId,
								issuer: backend.issuer,
								bootstrap: backend.bootstrap,
								readBootstrapRow: backend.readBootstrapRow,
								readPolicyIdentity: backend.readPolicyIdentity,
								buildRuntime: backend.buildRuntime,
								listRegisteredFamilies: backend.listRegisteredFamilies,
								readInstant: backend.readInstant,
								resolveIdentity: backend.resolveIdentity,
								fenceIdentities: backend.fenceIdentities,
								seal: backend.seal,
								session: postgresControlSession(tx, shadowTables, "text"),
								unplacedResource: async () => undefined,
								uninitializedResource: async () => undefined,
								lockInitializedResource: async () => true,
								resourceExists: async () => true,
								readTenantBootstrap: async () => undefined,
								bindTenantCodec: async () => {},
							},
							capture,
							{ tenantId: fx.tenant, actor: user("alice"), idempotencyKey: key },
						);
					});
				} catch (error) {
					if (error instanceof HierarchyControlOutcome) return error.result;
					throw error;
				}
			};
			/** B / admission / effects (H, links, inventory, progress) / J (real and shadow). */
			const rows = async (text: string, values: unknown[] = []) => [...(await fx.q(text, values))];
			const state = async () => ({
				barrier: await fx.barrier(),
				admission: await fx.admission(),
				hierarchy: await rows(
					`SELECT revision::text AS revision FROM ${fx.tables.hierarchyTenant} WHERE tenant_id = $1`,
					[fx.tenant],
				),
				links: await rows(
					`SELECT * FROM ${fx.tables.link} WHERE tenant_id = $1 ORDER BY resource_type, resource_id`,
					[fx.tenant],
				),
				inventory: await rows(`SELECT * FROM ${fx.tables.inventory} WHERE tenant_id = $1`, [
					fx.tenant,
				]),
				progress: await rows(`SELECT * FROM ${fx.tables.verifierProgress} WHERE tenant_id = $1`, [
					fx.tenant,
				]),
				receipts: await fx.receipts(),
				shadow: await rows(`SELECT * FROM ${shadowName} ORDER BY idempotency_key`),
			});
			await copy("exact", {});
			// The genuine activation receipt replays exactly, and the replay attempt rolled back: B,
			// admission, effects and J are unchanged.
			const beforeExact = await state();
			expect(await replay("exact")).toMatchObject({ status: "activated" });
			expect(await state()).toEqual(beforeExact);
			await copy("wrong-digest", { result_digest: `sha256:${"0".repeat(64)}` });
			const before = await state();
			await refusal(replay("wrong-digest"), "corrupt");
			expect(await state()).toEqual(before);
			// The real J table keeps its SQL enforcement.
			await expect(
				fx.q(`UPDATE ${fx.tables.controlReceipt} SET result_kind = 'enrolled'`).execute(),
			).rejects.toThrow("rolebook control receipts are immutable");
		} finally {
			await fx.close();
		}
	},
	25_000,
);

for (const { change } of corpus.cases.filter(
	(c) => c.change === "rotate-epoch" || c.change === "swap-receipt-semantics",
))
	postgresTest(
		`receipt-bound control activation: ${change}`,
		async () => {
			const fx = await setup();
			try {
				const tenant = fx.tenant;
				const table = fx.tables;
				const query = (statement: string) => fx.q(statement);
				const link = () =>
					query(
						`SELECT last_admitted_lifecycle_generation,last_admitted_receipt_digest FROM ${table.admission}`,
					);
				const activate = (key: string) => fx.as("alice").activate({ idempotencyKey: key });
				const reaching = definePolicy({
					...policy,
					roles: {
						...policy.roles,
						folder_viewer: {
							scope: "folder",
							rules: [{ effect: "allow", permission: "document:read" }],
						},
					},
				} as never);
				await publish(fx.store, reaching);
				await fx.activateTenant();
				const grant = async () => {
					await query(
						`INSERT INTO ${table.link} (tenant_id, resource_type, resource_id, subtree_height, link_revision) VALUES ('${tenant}','folder','root',0,1)`,
					);
					await query(
						`INSERT INTO folder(workspace_id,id,version) VALUES ('${tenant}','root','v1' )`,
					);
					await query(
						`INSERT INTO ${fx.folderMemberTable} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('${tenant}','root','user','bob','viewer',now(),'user','alice')`,
					);
				};
				if (change === "rotate-epoch") {
					await grant();
					await fx.primary.sharing.refresh();
					const preview = await fx.primary.sharing.policies.previewImpact({
						candidate: policyDigest(reaching),
						tenantId: tenant,
						sample: { subjects: [user("alice")], resourceType: "folder", perSubjectLimit: 1 },
					});
					expect(preview).toMatchObject({ ok: true });
					expect(
						await fx.primary.sharing.policies.previewImpact({
							candidate: policyDigest(reaching),
							tenantId: tenant,
							pairs: [{ subject: user("alice"), resource: { type: "folder", id: "missing" } }],
						}),
					).toMatchObject({ ok: true });

					const next = await fx.deployment("rotated-epoch");
					const operations = postgresHierarchyControlOperations(next.control);
					if (!operations) throw new Error("Missing control operations");
					expect(await operations.rotateAuthorityEpoch(tenant)).toMatchObject({
						status: "rotated",
					});
					const cleared = await link();
					expect(cleared).toEqual([
						{ last_admitted_receipt_digest: null, last_admitted_lifecycle_generation: null },
					]);
					const authority = postgresHierarchyControlAuthorityOf(next.control);
					if (!authority) throw new Error("Missing hierarchy authority");
					const pointer = await fx.store.readActivePointer();
					const build = getVersionedTransactionRuntime(fx.primary.sharing).buildFromStoredState({
						tenantId: tenant,
						pointer,
						version: await fx.store.readVersion({ digest: pointer.digest ?? "" }),
						tenantRoles: await fx.store.readTenantRoles({ tenantId: tenant }),
						evaluatedAt: new Date().toISOString(),
					});
					const hierarchy = hierarchyReadRuntime(build.runtime.access);
					if (!hierarchy) throw new Error("Missing hierarchy runtime");
					const store = createPostgresHierarchyStore({
						executor: fx.executor,
						bootstrap: fx.bootstrapProvider,
						profile: fx.profile,
						policyStore: fx.policyStoreConfig,
					});
					const input = {
						tenantId: tenant,
						authorityEpoch: authority.authorityEpoch,
						policy: build.runtime.access.policy,
						graph: hierarchy.graph,
						inheritingTypes: authority.configuration.types,
						configurations: hierarchy.configurations,
						relations: authority.families,
						configurationGeneration: authority.configurationGeneration,
						expectedPolicy: build.expectedPolicy,
						customRoleViews: build.customRoleViews ?? [],
					};
					expect(await store.inventoryBatch(input)).toMatchObject({
						status: "blocked",
						role: "viewer",
					});
					expect(await store.activate(input)).toMatchObject({ status: "inventory_incomplete" });
					expect(await operations.runInventoryBatch(tenant)).toMatchObject({
						status: "inventory_incomplete",
					});
					expect(
						await fx.as("alice", next.control).activate({ idempotencyKey: "rotated" }),
					).toEqual({
						status: "inventory_incomplete",
					});
					expect(await link()).toEqual(cleared);
					return;
				}
				const first = await link();
				await publish(fx.store, policy2);
				expect(await activate("begin")).toMatchObject({ status: "inventory_incomplete" });
				expect(await fx.operations.runInventoryBatch(tenant)).toMatchObject({ status: "complete" });
				const changed = await fx.deployment(EPOCH, undefined, false, true);
				expect(await fx.as("alice", changed.control).activate({ idempotencyKey: "drift" })).toEqual(
					{
						status: "inventory_incomplete",
					},
				);
				expect(await link()).toEqual(first);
				expect(await activate("second")).toMatchObject({ status: "activated" });
				const second = await link();
				expect(second).not.toEqual(first);
				await publish(fx.store, reaching);
				expect(await activate("restore")).toMatchObject({ status: "inventory_incomplete" });
				await query(
					`UPDATE ${table.authoritySemantics} SET (semantics_json,semantics_digest)=(SELECT semantics_json,semantics_digest FROM ${table.authoritySemantics} ORDER BY lifecycle_generation LIMIT 1) WHERE lifecycle_generation=(SELECT MAX(lifecycle_generation) FROM ${table.authoritySemantics})`,
				);
				await grant();
				expect(await fx.operations.runInventoryBatch(tenant)).toMatchObject({
					status: "inventory_incomplete",
				});
				expect(await activate("tampered")).toEqual({ status: "inventory_incomplete" });
				expect(await link()).toEqual(second);
			} finally {
				await fx.close();
			}
		},
		60000,
	);

postgresTest(
	"corrupt admission links and unreadable authenticated preimages fail closed",
	async () => {
		const fx = await setup();
		try {
			await fx.activateTenant();
			const table = fx.tables;
			const query = (statement: string) => fx.q(statement);
			const readLink = () =>
				query(
					`SELECT last_admitted_receipt_digest,last_admitted_lifecycle_generation FROM ${table.admission}`,
				);
			const before = await readLink();
			expect(
				await query(
					`UPDATE ${table.admission} SET bootstrap_descriptor_digest='sha256:${"f".repeat(64)}'`,
				).then(
					() => null,
					(e) => String(e),
				),
			).toContain("immutable");
			expect(await readLink()).toEqual(before);
			const scan = () => fx.as("alice").previewPublishReadmission({ candidatePolicy: policy });
			for (const text of ["{", "null", "[]", "false"]) {
				const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
				await query(
					`UPDATE ${table.authoritySemantics} SET receipt_preimage_json='${text}',receipt_digest='${digest}'`,
				);
				await query(
					`UPDATE ${table.admission} SET receipt_digest='${digest}',last_admitted_receipt_digest='${digest}'`,
				);
				expect(await scan()).toMatchObject({ status: "baseline_missing", blocking: [] });
			}
			const good = `'sha256:${"f".repeat(64)}'`;
			const malformed = [
				"last_admitted_lifecycle_generation=0",
				"last_admitted_lifecycle_generation=-1",
				"last_admitted_receipt_digest='invalid'",
				"last_admitted_receipt_digest=NULL",
				"last_admitted_lifecycle_generation=NULL",
			];
			for (const set of malformed)
				expect(
					await query(`UPDATE ${table.admission} SET ${set}`).then(
						() => null,
						(e) => String(e),
					),
				).toMatch(/constraint/i);
			await query(`ALTER TABLE ${table.admission} DROP CONSTRAINT valid_last_admitted_link`);
			for (const set of malformed) {
				await query(
					`UPDATE ${table.admission} SET last_admitted_receipt_digest=${good},last_admitted_lifecycle_generation=lifecycle_generation`,
				);
				await query(`UPDATE ${table.admission} SET ${set}`);
				expect(await scan().catch((e: unknown) => e)).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "corrupt",
				});
			}
		} finally {
			await fx.close();
		}
	},
);

postgresTest(
	"adoption authorizes enrollment, resumes placement and replays receipts",
	async () => {
		const fx = await setup({ inheriting: true, recursiveFolders: true });
		try {
			const tenantId = fx.tenant;
			let admin = publicControl(fx.primary.options).forTenant({ tenantId, actor: user("alice") });
			const root = ref("workspace", "root"),
				folder = ref("folder", "nested"),
				document = ref("document", "doc");
			const deep = Array.from({ length: 16 }, (_, i) => ref("folder", `branch-${i}`));
			const tree = [root, folder, document, ...deep];
			const rootPlacement = { resource: root, parent: null };
			const batch = {
				idempotencyKey: "tree",
				placements: [
					{ resource: document, parent: folder },
					{ resource: folder, parent: root },
				],
			};
			const enroll = { idempotencyKey: "existing" };
			for (const target of tree) {
				await fx.q(
					`INSERT INTO "${fx.schema}"."${target.type}" (workspace_id,id,version) VALUES ($1,$2,'v1')`,
					[tenantId, target.id],
				);
			}
			await fx.q(
				`INSERT INTO "${fx.schema}".workspace (workspace_id,id,version) VALUES ('other','foreign','1')`,
			);
			expect(await fx.as("bob").enrollForAdoption(enroll)).toEqual({ status: "denied" });
			expect(await fx.as("nora").enrollForAdoption(enroll)).toEqual({ status: "denied" });
			expect(await admin.enrollForAdoption(enroll)).toMatchObject({ status: "not_initialized" });
			expect(await fx.admission()).toBeFalsy();
			for (const target of tree) {
				expect(
					await fx.primary.adapters[target.type]?.initializeResource({
						tenantId,
						resourceId: target.id,
						owner: user("alice"),
						actor: user("alice"),
						occurredAt: new Date(),
					}),
				).toBe("applied");
			}
			await fx.q(
				`INSERT INTO ${fx.folderMemberTable} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ($1, $2, 'user', 'bob', 'viewer', now(), 'user', 'alice')`,
				[tenantId, folder.id],
			);
			expect(await admin.enroll(enroll)).toMatchObject({ status: "unlinked_resources" });
			expect(await admin.enrollForAdoption(enroll)).toMatchObject({ status: "enrolled" });
			expect(await admin.enroll(enroll)).toEqual({ status: "conflict" });
			expect(await fx.operations.runInventoryBatch(tenantId)).toEqual({
				status: "inventory_incomplete",
			});
			expect(await admin.activate({ idempotencyKey: "go" })).toMatchObject({
				status: "unlinked_resources",
			});
			await refusal(
				admin.structure.create({
					resource: ref("workspace", "closed"),
					parent: null,
					occurredAt: new Date(),
					createResource: async () => "applied",
				}),
				"building",
			);
			const bad = { idempotencyKey: "bad", placements: [{ resource: folder, parent: null }] };
			expect(await admin.adoptBatch(bad)).toEqual({ status: "conflict" });
			const missing = {
				idempotencyKey: "missing",
				placements: [{ resource: folder, parent: ref("workspace", "foreign") }],
			};
			expect(await fx.as("bob").adoptBatch(missing)).toEqual({ status: "denied" });
			expect(await admin.adoptBatch(missing)).toEqual({
				status: "not_initialized",
				type: "workspace",
			});
			expect(await admin.adoptBatch(batch)).toEqual({ status: "conflict" });
			const receipt = fx.tables.controlReceipt;
			const originalReceipts = await fx.q(`SELECT * FROM ${receipt}`);
			await fx.q(`ALTER TABLE ${receipt} DROP CONSTRAINT rb_receipt_operation,DROP CONSTRAINT rb_receipt_result,DROP CONSTRAINT rb_receipt_pair,
 ADD CHECK(operation IN ('enroll','activate','release')),ADD CHECK(result_kind IN ('enrolled','activated','released_active','released_building')),
 ADD CHECK ((operation='enroll' AND result_kind='enrolled') OR (operation='activate' AND result_kind='activated') OR (operation='release' AND result_kind IN ('released_active','released_building')))`);
			const migrations = packageRoot.createHierarchyControlMigrations(fx.profile);
			const migration = migrations.find((m) => m.name.endsWith(receipt));
			const validation = migrations.find((m) => m.name.endsWith(`${receipt}:validate`));
			if (!migration || !validation) throw new Error("Missing receipt migration");
			await expect(fx.q(validation.sql).then((rows) => rows)).rejects.toThrow(
				"incompatible hierarchy control receipt checks",
			);
			await fx.q(migration.sql);
			await fx.q(validation.sql);
			await fx.q(
				`ALTER TABLE ${receipt} ADD CONSTRAINT stale_operation CHECK (operation <> 'adopt')`,
			);
			await expect(fx.q(validation.sql).then((rows) => rows)).rejects.toThrow(
				"incompatible hierarchy control receipt checks",
			);
			await fx.q(`ALTER TABLE ${receipt} DROP CONSTRAINT stale_operation`);
			expect(await fx.q(`SELECT * FROM ${receipt}`)).toEqual(originalReceipts);
			expect(
				await admin.adoptBatch({ idempotencyKey: "root", placements: [rootPlacement] }),
			).toMatchObject({ status: "adopted" });
			const next = await fx.deployment(EPOCH, undefined, false, false, "config-2");
			admin = publicControl(next.options).forTenant({ tenantId, actor: user("alice") });
			const operations = postgresHierarchyControlOperations(next.control);
			if (!operations) throw new Error("missing operations");
			await refusal(admin.adoptBatch(batch), "policy_incompatible");
			expect(await admin.activate({ idempotencyKey: "readmit" })).toEqual({
				status: "inventory_incomplete",
			});
			expect(await fx.admission()).toMatchObject({ state: "building", receipt_digest: null });
			expect(await admin.activate({ idempotencyKey: "go" })).toMatchObject({
				status: "unlinked_resources",
			});
			const state = async () => ({
				links: await fx.q(`SELECT * FROM ${fx.tables.link} ORDER BY resource_type,resource_id`),
				h: await fx.q(`SELECT * FROM ${fx.tables.hierarchyTenant}`),
				receipts: await fx.receipts(),
			});
			const before = await state();
			const chain = deep.map((resource, i) => ({
				resource,
				parent: i === 0 ? root : (deep[i - 1] as typeof root),
			}));
			expect(
				await admin.adoptBatch({
					idempotencyKey: "too-deep",
					placements: [...chain, { resource: document, parent: deep[15] as typeof root }],
				}),
			).toEqual({ status: "conflict" });
			expect(await state()).toEqual(before);
			expect(
				await admin.adoptBatch({
					idempotencyKey: "loop",
					placements: [
						{ resource: deep[0] as typeof root, parent: deep[1] as typeof root },
						{ resource: deep[1] as typeof root, parent: deep[0] as typeof root },
					],
				}),
			).toEqual({ status: "conflict" });
			expect(await state()).toEqual(before);
			await fx.q(
				`UPDATE "${fx.schema}".identity_projection SET expires_at=clock_timestamp()+interval '1 second' WHERE id='alice'`,
			);
			fx.trace.hook = async (text) => {
				if (text.startsWith("INSERT INTO") && text.includes(fx.tables.names.link)) {
					fx.trace.hook = undefined;
					await Bun.sleep(1050);
				}
			};
			const failure = await admin.adoptBatch(batch).catch((error: unknown) => error);
			expect(failure).toMatchObject({
				reason: expect.stringMatching(/^(identity_unavailable|dependency_unavailable)$/),
			});
			expect(await state()).toEqual(before);
			await fx.q(`UPDATE "${fx.schema}".identity_projection SET expires_at=NULL WHERE id='alice'`);
			fx.trace.statements.length = 0;
			const result = await admin.adoptBatch(batch);
			expect(result).toMatchObject({ status: "adopted" });
			const ranks = controlRanks(fx.trace.statements);
			expectCanonicalOrder(ranks);
			expect([...new Set(ranks.map(({ rank }) => rank))]).toEqual([
				1, 2, 3, 3.25, 4, 5, 6, 7.5, 8, 9,
			]);
			// The final bootstrap read is the commit fence re-proving its already-held lock.
			expect(
				fx.trace.statements
					.filter(
						({ text }) =>
							/FOR SHARE(?: OF r)?$/.test(text) &&
							(text.includes('"tenant_admin"') || text.endsWith(" OF r")),
					)
					.map(({ values }) => values[1]),
			).toEqual(["doc", "nested", "admin", "root", "admin"]);
			expect(
				await admin.adoptBatch({ ...batch, placements: [...batch.placements].reverse() }),
			).toEqual(result);
			expect(await admin.adoptBatch({ ...batch, placements: [rootPlacement] })).toEqual({
				status: "conflict",
			});
			expect(
				Number(
					(await fx.q(`SELECT subtree_height FROM ${fx.tables.link} WHERE resource_id='root'`))[0]
						.subtree_height,
				),
			).toBe(2);
			expect(
				await admin.adoptBatch({ idempotencyKey: "depth-limit", placements: chain }),
			).toMatchObject({ status: "adopted" });
			expect(await operations.runInventoryBatch(tenantId)).toEqual({
				status: "inventory_incomplete",
			});
			expect(await admin.activate({ idempotencyKey: "blocked" })).toEqual({
				status: "inventory_incomplete",
			});
			await fx.q(
				`DELETE FROM ${fx.folderMemberTable} WHERE tenant_id=$1 AND resource_id=$2 AND subject_id='bob'`,
				[tenantId, folder.id],
			);
			expect(await operations.runInventoryBatch(tenantId)).toEqual({ status: "complete" });
			expect(await admin.activate({ idempotencyKey: "go" })).toMatchObject({ status: "activated" });
			expect(await admin.adoptBatch(batch)).toEqual({ status: "conflict" });
			expect(await admin.adoptBatch({ ...batch, idempotencyKey: "later" })).toEqual({
				status: "invalid_state",
				state: "active",
			});
		} finally {
			await fx.close();
		}
	},
	60000,
);
