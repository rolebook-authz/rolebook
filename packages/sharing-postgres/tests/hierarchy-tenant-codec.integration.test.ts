/**
 * Codec packet v3 (normative v2): the PostgreSQL hierarchy-profile tenant-key codec on a real
 * PostgreSQL, uuid tenant + uuid resource descriptor, owning store/adapter/Sharing entries.
 *
 * Covered: the permanent header (install, guards, deferred admission guard, tamper ⇒ never flat);
 * canonical control keys (store and session refuse alias/malformed spellings; bound codec ⇒ no SQL);
 * enrolled alias refusal before R/G/T/E/I on core-entered routes (zero identity calls, no effect)
 * while flat alias spellings keep raw identity and their ordinary outcome; mixed registry flat
 * success then enrollment refusal; adoption vs first enrollment in both orders and concurrent first
 * binding; the trusted offline repair (alias A + sticky B + canonical flat B + inert alias B merge,
 * demotion, receipt/progress clearing, quarantine retained) and its atomic collision refusal.
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	createVersionedSharing,
	defineSharing,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { protectedWritePolicy } from "@rolebook/sharing-testkit";
import {
	HierarchyUnavailableError,
	hierarchyTypeGraph,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import {
	createHierarchyControlMigrations,
	createHierarchyControlRollbackMigrations,
	createPostgresHierarchyStore,
	HIERARCHY_CONTROL_PREFIX,
	hierarchyControlTables,
	postgresHierarchySession,
} from "../src/hierarchy-store.js";
import {
	createPolicyStoreMigrations,
	createPostgresLocalIdentityProjection,
	createPostgresProtectedWriteAdapter,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ProtectedUpdateGuard,
} from "../src/index.js";
import { applyPostgresMigrations } from "../src/migrate.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { createPostgresPolicyFence, createPostgresPolicyStore } from "../src/policy-store.js";
import { createProtectedWriteMigrations } from "../src/protected-write-migrations.js";
import { withSerializableRetry } from "../src/sql.js";
import { repairPostgresTenantKeyCodec } from "../src/tenant-key-codec-repair.js";
import {
	decodeBindingCodec,
	decodeCodecHeader,
	decodeRegistryCodec,
	isTenantKeyNoncanonical,
	normalizeControlTenantKey,
	unanimousContextCodec,
} from "../src/tenant-key-codec.js";
import { postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const ENR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ENR_UPPER = ENR.toUpperCase();
const ENR_BRACED = `{${ENR}}`;
const ENR_HEXONLY = ENR.replaceAll("-", "");
const FLAT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FLAT_UPPER = FLAT.toUpperCase();
const T2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DOC = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const user = (id: string) => ({ type: "user", id });
const policy = definePolicy({
	resources: {
		tenant_admin: { actions: ["enroll"] },
		doc: { actions: ["read", "manage"] },
		note: { actions: ["read", "manage"] },
	},
	roles: {
		doc_owner: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "doc:manage" },
			],
		},
		doc_viewer: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] },
		note_owner: {
			scope: "note",
			rules: [
				{ effect: "allow", permission: "note:read" },
				{ effect: "allow", permission: "note:manage" },
			],
		},
		note_viewer: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] },
	},
});
const graph = hierarchyTypeGraph(policy.resources);

/*
 * C0 diagnostic phase markers. OPT-IN and off by default:
 * only when ROLEBOOK_C0_PHASE_LOG names a file does a marked step (a) tag the pinned admin
 * backend's application_name with `c0diag:<case>:<phase>` so an external sampler can join a slow
 * statement to pg_stat_activity/pg_locks, and (b) append monotonic start/end/error markers.
 * Without the variable the work runs unchanged and no extra statement is sent. No assertion,
 * statement, fixture or deadline depends on it.
 */
const phaseLog = process.env.ROLEBOOK_C0_PHASE_LOG;
const phaseOrigin = performance.now();
async function phase<T>(
	sql: Bun.SQL,
	label: string,
	name: string,
	work: () => Promise<T>,
): Promise<T> {
	if (!phaseLog) return work();
	const tag = `c0diag:${label}:${name}`.slice(0, 63);
	const mark = (event: string) =>
		appendFileSync(
			phaseLog,
			`${JSON.stringify({ ms: Math.round((performance.now() - phaseOrigin) * 10) / 10, at: new Date().toISOString(), case: label, phase: name, event, tag })}\n`,
		);
	mark("start");
	try {
		await sql.unsafe(`SET application_name = '${tag.replaceAll("'", "''")}'`);
		const result = await work();
		mark("end");
		return result;
	} catch (error) {
		mark("error");
		throw error;
	}
}

async function codecFixture(label = "codec") {
	if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const schema = `rb_codec_${suffix}`;
	// One pinned admin connection (search_path for the unqualified policy-store migrations).
	const sql = new Bun.SQL({ url: postgresTestUrl, max: 1 });
	const q = async (text: string, values: unknown[] = []) =>
		[...(await sql.unsafe(text, values as never))] as Record<string, unknown>[];
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema},pg_catalog`,
		...(phaseLog ? { application_name: `c0diag:${label}:pool`.slice(0, 63) } : {}),
	});
	// Every statement the adapter/store/session sends (the "no SQL" evidence).
	const trace: string[] = [];
	const executor = createPgExecutor({
		async connect() {
			const client = await pool.connect();
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(text: string, values?: readonly unknown[]) {
					trace.push(text);
					return client.query(text, values ? [...values] : undefined);
				},
				release(error?: Error | boolean) {
					client.release(error);
				},
			} as never;
		},
	});
	await phase(sql, label, "create-schema", () => q(`CREATE SCHEMA "${schema}"`));
	await phase(sql, label, "search-path", () => q(`SET search_path TO "${schema}", pg_catalog`));
	await phase(sql, label, "create-table-doc", () =>
		q(`CREATE TABLE "${schema}".doc (workspace_id uuid NOT NULL, id uuid NOT NULL,
  version text NOT NULL, PRIMARY KEY (workspace_id, id))`),
	);
	const descriptor = {
		resourceType: "doc",
		table: [schema, "doc"] as const,
		sharingTablePrefix: `rbc_${suffix}`,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		tenantSqlType: "uuid" as const,
		resourceSqlType: "uuid" as const,
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "doc", id: String(row.id) }, [], {}),
	};
	const noteDescriptor = {
		resourceType: "note",
		table: [schema, "note"] as const,
		sharingTablePrefix: `rbn_${suffix}`,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "note", id: String(row.id) }, [], {}),
	};
	const migrate = async () => {
		for (const migration of createResourceSharingMigrations(descriptor)) await q(migration.sql);
	};
	await phase(sql, label, "sharing-migrations", migrate);
	await phase(sql, label, "policy-store-migrations", async () => {
		for (const migration of createPolicyStoreMigrations()) await q(migration.sql);
	});
	const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
	const tables = hierarchyControlTables(profile);
	const policyStore = { schema, tablePrefix: "rolebook" } as const;
	await phase(sql, label, "catalog-registration-migrations", async () => {
		for (const migration of createPolicyCatalogRegistrationMigrations({
			policyStore,
			profiles: [profile],
		}))
			await q(migration.sql);
	});
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		lockEligibleSubjects: async () => true,
		readEligibleSubjects: async () => ({ eligible: true, expiryDependencies: [] }),
	});
	const store = createPostgresHierarchyStore({ executor, profile, policyStore });
	const enroll = (tenantId: string) =>
		store.enroll(graph, {
			tenantId,
			authorityEpoch: "epoch-1",
			configurationGeneration: "config-1",
			policyGeneration: "0",
			tenantRolesRevision: "0",
			enrolledTypes: ["doc"],
			bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
		});
	const calls: string[] = [];
	const identity = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}): Promise<TenantPrincipal> {
			calls.push(`${input.tenantId}:${input.subject.id}`);
			return {
				eligible: true,
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
			};
		},
		// Generic page bracket (the codec fixture's adapter has no in-snapshot page identity): every
		// call is recorded so a pre-bracket refusal can prove it was never reached.
		async resolvePagePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}) {
			calls.push(`page:${input.tenantId}:${input.subject.id}`);
			return {
				principal: {
					eligible: true,
					subject: input.subject,
					tenantScope: { type: "workspace", id: input.tenantId },
					assignments: [],
				},
				expiryDependencies: [],
				epoch: "codec-fixture",
				revision: "1",
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				doc: {
					adapter,
					memberRoles: { viewer: "doc_viewer" },
					ownershipRole: "doc_owner",
					actions: { read: "doc:read" },
					management: { members: "doc:manage", invitations: "doc:manage", ownership: "doc:manage" },
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(invitationKey),
	});
	let keys = 0;
	const grant = (tenantId: string, resourceId = DOC) => {
		keys += 1;
		return sharing.forTenant({ tenantId, actor: user("owner") }).execute({
			kind: "grantRole",
			resource: { type: "doc", id: resourceId },
			subject: user("bob"),
			role: "viewer",
			idempotencyKey: `g-${keys}`,
		});
	};
	const authorize = (tenantId: string) =>
		sharing
			.forTenant({ tenantId, actor: user("owner") })
			.authorize({ resource: { type: "doc", id: DOC }, action: "read" });
	const listAccessible = (tenantId: string) =>
		sharing
			.forTenant({ tenantId, actor: user("owner") })
			.listAccessible({ type: "doc", action: "read", limit: 10 });
	const seed = async (tenantId: string, resourceId = DOC) => {
		await q(`INSERT INTO "${schema}".doc (workspace_id, id, version) VALUES ($1, $2, 'v1')`, [
			tenantId,
			resourceId,
		]);
		return adapter.initializeResource({
			tenantId,
			resourceId,
			owner: user("owner"),
			actor: user("owner"),
			occurredAt: new Date(),
		});
	};
	const header = async () =>
		(await q(`SELECT state, codec FROM ${tables.tenantKeyCodec}`)) as {
			state: string;
			codec: string | null;
		}[];
	const control = async () => ({
		b: await q(
			`SELECT tenant_id, revision::text AS revision, enrollment_lifecycle::text AS sticky FROM ${tables.barrier} ORDER BY 1`,
		),
		a: await q(
			`SELECT tenant_id, state, resumes_state, lifecycle_generation::text AS lifecycle, receipt_digest, receipt_bootstrap_digest, inheriting_types, quarantine_type, quarantine_id, quarantine_reason FROM ${tables.admission} ORDER BY 1`,
		),
		h: await q(
			`SELECT tenant_id, revision::text AS revision FROM ${tables.hierarchyTenant} ORDER BY 1`,
		),
		link: await q(
			`SELECT tenant_id, resource_type, resource_id, parent_id FROM ${tables.link} ORDER BY 1, 3`,
		),
		inventory: await q(`SELECT tenant_id FROM ${tables.inventory} ORDER BY 1`),
		p: await q(
			`SELECT tenant_id, subject_id, generation::text AS generation FROM ${tables.principalGeneration} ORDER BY 1, 2`,
		),
		// C1: control receipts J and verifier progress (deleted for rewritten keys, never re-keyed).
		j: await q(
			`SELECT tenant_id, idempotency_key, operation FROM ${tables.controlReceipt} ORDER BY 1, 2`,
		),
		progress: await q(`SELECT tenant_id, pass FROM ${tables.verifierProgress} ORDER BY 1`),
		header: await header(),
	});
	const members = async () =>
		Number(
			(
				await q(
					`SELECT count(*)::int AS n FROM "${schema}"."${descriptor.sharingTablePrefix}_rolebook_member"`,
				)
			)[0]?.n,
		);
	const close = async () => {
		await pool.end();
		await phase(sql, label, "drop-schema", () => q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`));
		await sql.close();
	};
	return {
		label,
		schema,
		sql,
		q,
		pool,
		trace,
		executor,
		descriptor,
		noteDescriptor,
		migrate,
		profile,
		tables,
		adapter,
		store,
		enroll,
		calls,
		sharing,
		grant,
		authorize,
		listAccessible,
		seed,
		header,
		control,
		members,
		close,
	};
}

const refusal = (promise: Promise<unknown>) =>
	promise.then(
		() => new Error("expected a refusal"),
		(reason: unknown) => reason,
	);

describe("codec decoders (no I/O)", () => {
	test("normalize, binding/registry decode, header decode, context unanimity", () => {
		expect<string | undefined>(normalizeControlTenantKey(ENR_UPPER, "uuid")).toBe(ENR as string);
		expect<string | undefined>(normalizeControlTenantKey(ENR_BRACED, "uuid")).toBe(ENR as string);
		expect<string | undefined>(normalizeControlTenantKey(ENR_HEXONLY, "uuid")).toBe(ENR as string);
		expect<string | undefined>(normalizeControlTenantKey("not-a-uuid", "uuid")).toBeUndefined();
		expect<string | undefined>(normalizeControlTenantKey(ENR_UPPER, "text")).toBe(
			ENR_UPPER as string,
		);
		expect(normalizeControlTenantKey("a\u0000b", "text")).toBeUndefined();
		expect(decodeBindingCodec("doc|s.doc|w|id|uuid|uuid|v|r")).toBe("uuid");
		for (const bad of ["doc|s.doc|w|id|UUID|uuid|v|r", "doc|s.doc|w|id|uuid|uuid|v", 7])
			expect(() => decodeBindingCodec(bad)).toThrow("profile_mismatch");
		expect(decodeRegistryCodec(["a|b|c|d|text|text|v|r", "a|b|c|d|uuid|text|v|r"])).toBe("mixed");
		expect(decodeRegistryCodec([])).toBe("empty");
		const tables = hierarchyControlTables({ schema: "s", prefix: "p" });
		const row = { profile_id: tables.profileId, version: 1 };
		expect(decodeCodecHeader([{ ...row, state: "bound", codec: "uuid" }], tables)).toEqual({
			state: "bound",
			codec: "uuid",
		});
		for (const rows of [
			[],
			[{ ...row, state: "bound", codec: null }],
			[{ ...row, state: "unbound", codec: "text" }],
			[{ ...row, state: "weird", codec: null }],
			[{ ...row, profile_id: "other", state: "unbound", codec: null }],
			[{ ...row, version: 2, state: "unbound", codec: null }],
			[
				{ ...row, state: "unbound", codec: null },
				{ ...row, state: "unbound", codec: null },
			],
		])
			expect(() => decodeCodecHeader(rows as never, tables)).toThrow("profile_mismatch");
		expect(() => unanimousContextCodec(["uuid", "text"])).toThrow(TypeError);
		expect(unanimousContextCodec(["uuid", "uuid"])).toBe("uuid");
	});
});

postgresTest(
	"canonical control keys: aliases/malformed uuids refused; first enrollment binds uuid; bound ⇒ no SQL",
	async () => {
		const fx = await codecFixture("canonical");
		try {
			const at = <T>(name: string, work: () => Promise<T>) => phase(fx.sql, fx.label, name, work);
			expect(await at("header-initial", fx.header)).toEqual([{ state: "unbound", codec: null }]);
			expect(await at("seed-enr", () => fx.seed(ENR))).toBe("applied");
			for (const alias of [ENR_UPPER, ENR_BRACED, ENR_HEXONLY, "not-a-uuid"]) {
				const error = await at("enroll-alias-refused", () => refusal(fx.enroll(alias)));
				expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
				expect(isTenantKeyNoncanonical(error)).toBe(true);
			}
			const before = await at("control-before", fx.control);
			expect(before.a).toEqual([]);
			expect(before.b).toEqual([{ tenant_id: ENR, revision: "0", sticky: null }]);
			expect(before.header).toEqual([{ state: "unbound", codec: null }]);
			expect(await at("enroll-canonical", () => fx.enroll(ENR))).toMatchObject({
				status: "enrolled",
			});
			const after = await at("control-after", fx.control);
			expect(after.header).toEqual([{ state: "bound", codec: "uuid" }]);
			expect(after.a.map((row) => row.tenant_id)).toEqual([ENR]);
			expect(after.h.map((row) => row.tenant_id)).toEqual([ENR]);
			expect(after.b).toEqual([{ tenant_id: ENR, revision: "1", sticky: "1" }]);
			// Bound codec is remembered: alias/malformed keys are refused before any SQL.
			fx.trace.length = 0;
			for (const alias of [ENR_UPPER, ENR_BRACED, "not-a-uuid"]) {
				expect(isTenantKeyNoncanonical(await refusal(fx.enroll(alias)))).toBe(true);
				expect(
					isTenantKeyNoncanonical(
						await refusal(
							fx.store.confirmQuarantine(graph, alias, "epoch-1", { type: "doc", id: DOC }),
						),
					),
				).toBe(true);
			}
			expect(fx.trace).toEqual([]);
			// The control session asserts canonical keys at runtime before its SQL.
			await withSerializableRetry(fx.executor, async (tx) => {
				const session = postgresHierarchySession(tx, fx.tables, "uuid");
				fx.trace.length = 0;
				expect(
					isTenantKeyNoncanonical(await refusal(session.ensureBarrier(ENR_UPPER, "shared"))),
				).toBe(true);
				expect(
					isTenantKeyNoncanonical(await refusal(session.readAdmission("not-a-uuid", "none"))),
				).toBe(true);
				expect(fx.trace).toEqual([]);
				expect(await session.readAdmission(ENR, "none")).toMatchObject({ tenantId: ENR });
			});
			expect(await fx.enroll(ENR)).toMatchObject({ status: "already_enrolled" });
			expect((await fx.control()).a).toHaveLength(1);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"C0-1: UUID pages and commands refuse enrolled aliases and a damaged codec header before generic identity or resource reads",
	async () => {
		const fx = await codecFixture();
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.seed(FLAT)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			const membersBefore = await fx.members();
			// Statements beyond the tenant boundary (resource/sharing/policy/identity relations).
			const pastTenantBoundary = () =>
				fx.trace.filter(
					(text) =>
						/rolebook_(policy|tenant_role|pointer|version)|_rolebook_(member|owner|invitation|idempotency|audit)|"doc"|identity/.test(
							text,
						) && !/descriptor_profile|tenant_key_codec|hierarchy_control_profile_id/.test(text),
				);
			const accept = (tenantId: string) =>
				fx.sharing.forTenant({ tenantId, actor: user("bob") }).execute({
					kind: "acceptInvitation",
					resource: { type: "doc", id: DOC },
					token: "nope.secret-0123456789abcdef",
					idempotencyKey: `acc-${tenantId}`,
				} as never);
			const check = async (tenantId: string) => {
				fx.calls.length = 0;
				fx.trace.length = 0;
				for (const attempt of [
					() => fx.listAccessible(tenantId),
					() => fx.grant(tenantId),
					() => accept(tenantId),
				]) {
					const outcome = await refusal(attempt());
					// The original typed tenant refusal: never ACCESS_LISTING_UNAVAILABLE /
					// snapshot_unavailable, never a 200-style mutation result.
					expect(outcome).toBeInstanceOf(HierarchyUnavailableError);
					expect(outcome).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "profile_mismatch",
					});
				}
				// No generic identity (ordinary or pre-bracket page), no resource/planner/token work.
				expect(fx.calls).toEqual([]);
				expect(pastTenantBoundary()).toEqual([]);
				expect(await fx.members()).toBe(membersBefore);
			};
			// A canonical flat tenant can use bracketed identity on the same adapter.
			fx.calls.length = 0;
			const page = await fx.listAccessible(FLAT);
			expect(page.resources.map((item) => item.resource.id)).toEqual([DOC]);
			expect(fx.calls).toEqual([`page:${FLAT}:owner`, `page:${FLAT}:owner`]);
			fx.calls.length = 0;
			// Strict pages require a canonical UUID even on flat storage. An enrolled
			// tenant cannot fall back to this adapter's generic identity either.
			for (const tenantId of [FLAT_UPPER, "malformed-uuid", ENR]) {
				const error = await refusal(fx.listAccessible(tenantId));
				expect(error).toBeInstanceOf(HierarchyUnavailableError);
				expect(error).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: tenantId === ENR ? "enrolled" : "profile_mismatch",
				});
			}
			expect(fx.calls).toEqual([]);
			// 1. Enrolled canonical tenant addressed by an uppercase alias.
			await check(ENR_UPPER);
			// 2. TEST-ONLY tamper: header repair_required (profile-wide) — also for a flat tenant.
			await fx.q(`ALTER TABLE ${fx.tables.tenantKeyCodec} DISABLE TRIGGER USER`);
			await fx.q(`UPDATE ${fx.tables.tenantKeyCodec} SET state = 'repair_required', codec = NULL`);
			await fx.q(`ALTER TABLE ${fx.tables.tenantKeyCodec} ENABLE TRIGGER USER`);
			await check(FLAT);
			await check(ENR);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"enrolled alias refused before R/G/T/E/I on core routes; flat aliases keep raw identity and outcomes",
	async () => {
		const fx = await codecFixture();
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			// Flat tenant created through an ALIAS spelling: the barrier key is canonical, the row too.
			expect(await fx.seed(FLAT_UPPER)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			const membersBefore = await fx.members();
			fx.calls.length = 0;
			fx.trace.length = 0;
			for (const alias of [ENR_UPPER, ENR_BRACED, ENR_HEXONLY]) {
				expect(await refusal(fx.grant(alias))).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "profile_mismatch",
				});
				const read = await refusal(fx.authorize(alias));
				expect(read).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
				const init = await refusal(
					fx.adapter.initializeResource({
						tenantId: alias,
						resourceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
						owner: user("owner"),
						actor: user("owner"),
						occurredAt: new Date(),
					}),
				);
				expect(init).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
				expect(isTenantKeyNoncanonical(init)).toBe(true);
			}
			// Zero generic identity calls (E/I never reached) and no policy/bootstrap/member read or
			// write for the aliases: every statement is profile binding, header, B or A.
			expect(fx.calls).toEqual([]);
			const reached = fx.trace.filter(
				(text) =>
					/rolebook_(policy|tenant_role|pointer|version)|_rolebook_(member|owner|invitation|idempotency)|identity/.test(
						text,
					) && !/descriptor_profile|tenant_key_codec|hierarchy_control_profile_id/.test(text),
			);
			expect(reached).toEqual([]);
			expect(await fx.members()).toBe(membersBefore);
			// The canonical spelling keeps the existing enrolled refusal.
			expect(await refusal(fx.authorize(ENR))).toMatchObject({ reason: "enrolled" });
			// Flat alias spelling: unchanged ordinary outcome, identity receives the RAW spelling.
			expect(await fx.grant(FLAT_UPPER)).toMatchObject({ ok: true });
			expect(fx.calls).toContain(`${FLAT_UPPER}:owner`);
			expect(await fx.authorize(FLAT_UPPER)).toMatchObject({ allowed: true });
			const barriers = (await fx.control()).b.map((row) => row.tenant_id);
			expect(barriers).toEqual([ENR, FLAT]);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"mixed-codec registry: flat writes succeed on both families; first enrollment refused with no effect",
	async () => {
		const fx = await codecFixture();
		try {
			await fx.q(`CREATE TABLE "${fx.schema}".note (workspace_id text NOT NULL, id text NOT NULL,
  version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
			for (const migration of createResourceSharingMigrations(fx.noteDescriptor))
				await fx.q(migration.sql);
			const notes = createPostgresSharingAdapter({
				executor: fx.executor,
				resource: fx.noteDescriptor,
				lockEligibleSubjects: async () => true,
			});
			expect(await fx.seed(ENR)).toBe("applied");
			await fx.q(
				`INSERT INTO "${fx.schema}".note (workspace_id, id, version) VALUES ('t-text', 'n1', 'v1')`,
			);
			expect(
				await notes.initializeResource({
					tenantId: "t-text",
					resourceId: "n1",
					owner: user("owner"),
					actor: user("owner"),
					occurredAt: new Date(),
				}),
			).toBe("applied");
			expect(await fx.grant(ENR)).toMatchObject({ ok: true });
			const before = await fx.control();
			expect(await refusal(fx.enroll(ENR))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "profile_mismatch",
			});
			expect(await fx.control()).toEqual(before);
			expect(before.header).toEqual([{ state: "unbound", codec: null }]);
			expect(before.a).toEqual([]);
			expect(before.b.every((row) => row.sticky === null)).toBe(true);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"descriptor adoption vs first enrollment: both orders serialize on T0; concurrent first binders agree",
	async () => {
		// Order 1: enrollment committed first ⇒ adoption of another family is refused.
		const first = await codecFixture();
		try {
			expect(await first.seed(ENR)).toBe("applied");
			expect(await first.enroll(ENR)).toMatchObject({ status: "enrolled" });
			await first.q(`CREATE TABLE "${first.schema}".note (workspace_id text NOT NULL, id text NOT NULL,
  version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
			const adopt = async () => {
				for (const migration of createResourceSharingMigrations(first.noteDescriptor))
					await first.q(migration.sql);
			};
			await expect(adopt()).rejects.toThrow("already has admitted tenants");
			expect(await first.header()).toEqual([{ state: "bound", codec: "uuid" }]);
		} finally {
			await first.close();
		}
		// Order 2: adoption holds T0 (uncommitted) ⇒ enrollment waits, then sees the mixed registry.
		const second = await codecFixture();
		const other = new Bun.SQL({ url: postgresTestUrl as string, max: 1 });
		try {
			expect(await second.seed(ENR)).toBe("applied");
			await second.q(`CREATE TABLE "${second.schema}".note (workspace_id text NOT NULL, id text NOT NULL,
  version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
			let release!: () => void;
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			let held!: () => void;
			const holding = new Promise<void>((resolve) => {
				held = resolve;
			});
			const adoption = other.begin(async (tx) => {
				await tx.unsafe(`SET LOCAL search_path TO "${second.schema}", pg_catalog`);
				for (const migration of createResourceSharingMigrations(second.noteDescriptor))
					await tx.unsafe(migration.sql);
				held();
				await released;
			});
			await holding;
			const enrolling = refusal(second.enroll(ENR));
			// The enrollment is blocked on the registry lock while the adoption is open.
			let waiting = 0;
			for (let attempt = 0; attempt < 50 && waiting === 0; attempt += 1) {
				await Bun.sleep(50);
				waiting = Number(
					(
						await second.q(
							`SELECT count(*)::int AS n FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND relation = to_regclass($1) AND NOT granted`,
							[second.tables.descriptorProfile],
						)
					)[0]?.n,
				);
			}
			expect(waiting).toBeGreaterThan(0);
			release();
			await adoption;
			expect(await enrolling).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "profile_mismatch",
			});
			const state = await second.control();
			expect(state.header).toEqual([{ state: "unbound", codec: null }]);
			expect(state.a).toEqual([]);
		} finally {
			await other.close();
			await second.close();
		}
		// Concurrent first binders (two tenants): one header, both admitted, same codec.
		const third = await codecFixture();
		try {
			expect(await third.seed(ENR)).toBe("applied");
			expect(await third.seed(T2)).toBe("applied");
			const results = await Promise.all([third.enroll(ENR), third.enroll(T2)]);
			expect(results).toEqual([
				expect.objectContaining({ status: "enrolled" }),
				expect.objectContaining({ status: "enrolled" }),
			]);
			const state = await third.control();
			expect(state.header).toEqual([{ state: "bound", codec: "uuid" }]);
			expect(state.a.map((row) => row.tenant_id)).toEqual([ENR, T2]);
		} finally {
			await third.close();
		}
	},
	90_000,
);

postgresTest(
	"header guards: permanent, transition-checked, deferred admission guard; missing header is never flat",
	async () => {
		const fx = await codecFixture();
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.seed(FLAT)).toBe("applied");
			const header = fx.tables.tenantKeyCodec;
			// Unbound: a raw admission insert cannot commit (deferred guard requires a bound header).
			await expect(
				fx.sql.begin(async (tx) => {
					await tx.unsafe(
						`UPDATE ${fx.tables.barrier} SET enrollment_lifecycle = 1 WHERE tenant_id = $1`,
						[ENR],
					);
					await tx.unsafe(
						`INSERT INTO ${fx.tables.admission} (tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor,
  configuration_generation, policy_generation, tenant_roles_revision, enrolled_types, bootstrap_type, bootstrap_id, bootstrap_incarnation)
VALUES ($1, 'building', 1, 'e', 1, 'c', 0, 0, '["doc"]', 'tenant_admin', 'admin', '1')`,
						[ENR],
					);
				}),
			).rejects.toThrow("requires a bound tenant key codec");
			expect((await fx.control()).a).toEqual([]);
			await expect(fx.q(`UPDATE ${header} SET state = 'bound'`)).rejects.toThrow();
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			for (const statement of [
				`UPDATE ${header} SET state = 'unbound', codec = NULL`,
				`UPDATE ${header} SET codec = 'text'`,
				`UPDATE ${header} SET state = 'repair_required', codec = NULL`,
				`INSERT INTO ${header} (profile_id, state, codec, version) VALUES ('x', 'unbound', NULL, 1)`,
				`DELETE FROM ${header}`,
				`TRUNCATE ${header}`,
			])
				await expect(fx.q(statement)).rejects.toThrow();
			expect(await fx.header()).toEqual([{ state: "bound", codec: "uuid" }]);
			// Bound: an alias admission copied from the real row cannot commit (canonical key).
			await expect(
				fx.sql.begin(async (tx) => {
					await tx.unsafe(
						`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 1, 1)`,
						[ENR_UPPER],
					);
					await tx.unsafe(
						`INSERT INTO ${fx.tables.admission} SELECT (jsonb_populate_record(NULL::${fx.tables.admission},
  to_jsonb(a) || jsonb_build_object('tenant_id', $1::text))).* FROM ${fx.tables.admission} a WHERE tenant_id = $2`,
						[ENR_UPPER, ENR],
					);
				}),
			).rejects.toThrow("not canonical");
			expect((await fx.control()).a.map((row) => row.tenant_id)).toEqual([ENR]);
			// TEST-ONLY tamper: the header relation removed ⇒ every route is profile_mismatch, never flat.
			await fx.q(`DROP TABLE ${header}`);
			expect(await refusal(fx.grant(FLAT))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "profile_mismatch",
			});
			expect(await refusal(fx.authorize(FLAT))).toMatchObject({ reason: "profile_mismatch" });
			expect(
				await refusal(
					fx.adapter.initializeResource({
						tenantId: FLAT,
						resourceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
						owner: user("owner"),
						actor: user("owner"),
						occurredAt: new Date(),
					}),
				),
			).toMatchObject({ reason: "profile_mismatch" });
			expect(await refusal(fx.enroll(T2))).toMatchObject({ reason: "profile_mismatch" });
		} finally {
			await fx.close();
		}
	},
	60_000,
);

/**
 * TEST-ONLY legacy simulation: the pre-codec schema had no header and no admission codec guard, and
 * an older facade could enroll an alias spelling. Drop both, write legacy rows copied from a real
 * admission, then rerun the ordinary migrations (which install the header `repair_required`).
 */
/** The B/A row-DELETE permanence triggers and their enablement state (`O` = enabled). */
async function permanenceTriggers(fx: Awaited<ReturnType<typeof codecFixture>>) {
	return fx.q(
		`SELECT tgname, tgenabled::text AS tgenabled FROM pg_trigger
WHERE tgrelid IN ($1::regclass, $2::regclass) AND tgname LIKE '%\\_refuse\\_delete' AND NOT tgisinternal ORDER BY tgname`,
		[fx.tables.barrier, fx.tables.admission],
	);
}

async function legacyRows(
	fx: Awaited<ReturnType<typeof codecFixture>>,
	template: string,
	write: (q: (text: string, values?: unknown[]) => Promise<unknown>) => Promise<void>,
) {
	await fx.q(
		`DROP TRIGGER ${JSON.stringify(`${fx.tables.names.admission}_codec_guard`)} ON ${fx.tables.admission}`,
	);
	await fx.q(`DROP TABLE ${fx.tables.tenantKeyCodec}`);
	const copyA = (alias: string, overrides: Record<string, unknown>) =>
		fx.q(
			`INSERT INTO ${fx.tables.admission} SELECT (jsonb_populate_record(NULL::${fx.tables.admission},
  to_jsonb(a) || $2::text::jsonb)).* FROM ${fx.tables.admission} a WHERE tenant_id = $1`,
			[template, JSON.stringify({ tenant_id: alias, ...overrides })],
		);
	await write(async (text, values) => {
		if (text.startsWith("COPY_A ")) {
			const [alias, overrides] = values as [string, Record<string, unknown>];
			return copyA(alias, overrides);
		}
		return fx.q(text, values);
	});
	await fx.migrate();
}

postgresTest(
	"offline repair: alias authority + canonical flat B + inert alias B merge; quarantine retained; receipts/progress cleared",
	async () => {
		const fx = await codecFixture();
		const L = "1111aaaa-1111-4111-8111-11111111aaaa";
		const L_UP = L.toUpperCase();
		const L_BRACED = `{${L}}`;
		const Q = "2222bbbb-2222-4222-8222-22222222bbbb";
		const Q_UP = Q.toUpperCase();
		const digest = `sha256:${"a".repeat(64)}`;
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.seed(FLAT)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			const template = (await fx.control()).a[0];
			await legacyRows(fx, ENR, async (run) => {
				const b = fx.tables.barrier;
				await run(
					`INSERT INTO ${b} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 7, 5), ($2, 9, NULL), ($3, 2, NULL)`,
					[L_UP, L, L_BRACED],
				);
				await run("COPY_A ", [
					L_UP,
					{
						state: "active",
						lifecycle_generation: 5,
						receipt_digest: "receipt-legacy",
						receipt_bootstrap_digest: digest,
						inheriting_types: '["doc"]',
					},
				]);
				await run(`INSERT INTO ${fx.tables.hierarchyTenant} (tenant_id, revision) VALUES ($1, 3)`, [
					L_UP,
				]);
				await run(
					`INSERT INTO ${fx.tables.link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES ($1, 'doc', 'p1', NULL, NULL, 1, 1), ($1, 'doc', 'c1', 'doc', 'p1', 0, 2)`,
					[L_UP],
				);
				await run(
					`INSERT INTO ${fx.tables.inventory} (tenant_id, lifecycle_generation, policy_generation, tenant_roles_revision,
  configuration_generation, scope_digest, relation_index, rows_scanned, complete) VALUES ($1, 5, 0, 0, 'config-1', 'x', 0, 3, true)`,
					[L_UP],
				);
				await run(
					`INSERT INTO ${fx.tables.principalGeneration} (tenant_id, subject_type, subject_id, generation) VALUES ($1, 'user', 'u1', 4)`,
					[L_UP],
				);
				await run(
					`INSERT INTO ${b} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 4, 3), ($2, 6, NULL)`,
					[Q_UP, Q],
				);
				await run("COPY_A ", [
					Q_UP,
					{
						state: "quarantined",
						resumes_state: "active",
						lifecycle_generation: 3,
						quarantine_type: "doc",
						quarantine_id: "q1",
						quarantine_reason: "missing_row",
						receipt_digest: "receipt-q",
						receipt_bootstrap_digest: digest,
					},
				]);
				await run(`INSERT INTO ${fx.tables.hierarchyTenant} (tenant_id, revision) VALUES ($1, 1)`, [
					Q_UP,
				]);
			});
			// The migration rerun closed the profile (legacy authority): every route unavailable.
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			expect(await refusal(fx.grant(FLAT))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "profile_mismatch",
			});
			expect(await refusal(fx.authorize(FLAT))).toMatchObject({ reason: "profile_mismatch" });
			expect(await refusal(fx.enroll(T2))).toMatchObject({ reason: "profile_mismatch" });
			const result = await repairPostgresTenantKeyCodec({
				executor: fx.executor,
				profile: fx.profile,
			});
			expect(result).toMatchObject({ status: "bound", codec: "uuid" });
			expect(
				result.status === "bound"
					? [...result.rewritten].sort((a, b) => (a.to < b.to ? -1 : 1))
					: [],
			).toEqual([
				{ from: L_UP, to: L },
				{ from: Q_UP, to: Q },
			]);
			const state = await fx.control();
			expect(state.header).toEqual([{ state: "bound", codec: "uuid" }]);
			// One canonical B per tenant at max+1, sticky lifecycle retained; no alias row survives.
			expect(state.b).toEqual([
				{ tenant_id: L, revision: "10", sticky: "5" },
				{ tenant_id: Q, revision: "7", sticky: "3" },
				{ tenant_id: ENR, revision: "1", sticky: "1" },
				{ tenant_id: FLAT, revision: "0", sticky: null },
			]);
			const admissions = new Map(state.a.map((row) => [row.tenant_id, row]));
			expect(admissions.get(L)).toEqual({
				tenant_id: L,
				state: "building",
				resumes_state: null,
				lifecycle: "10",
				receipt_digest: null,
				receipt_bootstrap_digest: null,
				inheriting_types: "[]",
				quarantine_type: null,
				quarantine_id: null,
				quarantine_reason: null,
			});
			expect(admissions.get(Q)).toEqual({
				tenant_id: Q,
				state: "quarantined",
				resumes_state: "building",
				lifecycle: "7",
				receipt_digest: null,
				receipt_bootstrap_digest: null,
				inheriting_types: "[]",
				quarantine_type: "doc",
				quarantine_id: "q1",
				quarantine_reason: "missing_row",
			});
			// The untouched canonical tenant keeps its admission exactly.
			expect(admissions.get(ENR)).toEqual(template);
			expect([...admissions.keys()].sort()).toEqual([L, Q, ENR].sort());
			expect(state.h).toEqual([
				{ tenant_id: L, revision: "4" },
				{ tenant_id: Q, revision: "2" },
				{ tenant_id: ENR, revision: "1" },
			]);
			expect(state.link).toEqual([
				{ tenant_id: L, resource_type: "doc", resource_id: "c1", parent_id: "p1" },
				{ tenant_id: L, resource_type: "doc", resource_id: "p1", parent_id: null },
			]);
			expect(state.inventory).toEqual([]);
			expect(state.p).toEqual([{ tenant_id: L, subject_id: "u1", generation: "4" }]);
			// Bootstrap descriptor digest and issuer carried, never rewritten.
			const issuer = await fx.q(
				`SELECT tenant_id, policy_store_id, bootstrap_descriptor_digest FROM ${fx.tables.admission} ORDER BY 1`,
			);
			expect(new Set(issuer.map((row) => row.policy_store_id)).size).toBe(1);
			// Profile reopened; the quarantined tenant is still unavailable (no release happened).
			expect(await fx.grant(FLAT)).toMatchObject({ ok: true });
			expect(await refusal(fx.grant(Q))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "enrolled",
			});
			expect(await refusal(fx.authorize(Q))).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
			expect(await refusal(fx.grant(L))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "enrolled",
			});
			expect(
				await repairPostgresTenantKeyCodec({ executor: fx.executor, profile: fx.profile }),
			).toEqual({
				status: "not_required",
				state: "bound",
			});
			// The two permanence triggers the repair disabled inside its transaction are enabled
			// again after commit, and still refuse row deletion.
			expect(await permanenceTriggers(fx)).toEqual([
				{ tgname: `${fx.tables.names.admission}_refuse_delete`, tgenabled: "O" },
				{ tgname: `${fx.tables.names.barrier}_refuse_delete`, tgenabled: "O" },
			]);
			await expect(
				fx.q(`DELETE FROM ${fx.tables.barrier} WHERE tenant_id = $1`, [FLAT]),
			).rejects.toThrow("permanent");
			await expect(
				fx.q(`DELETE FROM ${fx.tables.admission} WHERE tenant_id = $1`, [L]),
			).rejects.toThrow("permanent");
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"offline repair: a failure AFTER the permanence triggers are disabled rolls back rows, header and trigger state",
	async () => {
		const fx = await codecFixture();
		const L = "6666aaaa-6666-4666-8666-66666666aaaa";
		const L_UP = L.toUpperCase();
		const injectFn = `"${fx.schema}"."codec_repair_injected_failure"`;
		const injectTrigger = '"codec_repair_injected_failure"';
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			// TEST-ONLY legacy authority alias: sticky B + A + H + link + P under the uppercase spelling.
			await legacyRows(fx, ENR, async (run) => {
				await run(
					`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 4, 3)`,
					[L_UP],
				);
				await run("COPY_A ", [L_UP, { state: "building", lifecycle_generation: 3 }]);
				await run(`INSERT INTO ${fx.tables.hierarchyTenant} (tenant_id, revision) VALUES ($1, 2)`, [
					L_UP,
				]);
				await run(
					`INSERT INTO ${fx.tables.link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES ($1, 'doc', 'p1', NULL, NULL, 0, 1)`,
					[L_UP],
				);
				await run(
					`INSERT INTO ${fx.tables.principalGeneration} (tenant_id, subject_type, subject_id, generation) VALUES ($1, 'user', 'u1', 2)`,
					[L_UP],
				);
			});
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			// TEST-ONLY auxiliary BEFORE DELETE row trigger on A (NOT one of the named permanence
			// triggers, so the repair leaves it enabled). It fires on the old-alias A delete, which runs
			// after disablePermanence() and after the canonical B/A/H/link/P copies and the progress,
			// P, link and H deletes of the old spelling.
			await fx.q(`CREATE FUNCTION ${injectFn}() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE guard text;
BEGIN
  -- Records the named A permanence guard's state at the fault point (D = disabled).
  SELECT tgenabled::text INTO guard FROM pg_trigger
  WHERE tgrelid = TG_RELID AND tgname = '${fx.tables.names.admission}_refuse_delete';
  RAISE EXCEPTION 'codec repair injected failure (refuse_delete=%)', guard;
END;
$$`);
			await fx.q(
				`CREATE TRIGGER ${injectTrigger} BEFORE DELETE ON ${fx.tables.admission} FOR EACH ROW EXECUTE FUNCTION ${injectFn}()`,
			);
			const before = await fx.control();
			expect(before.a.map((row) => row.tenant_id).sort()).toEqual([L_UP, ENR].sort());
			await expect(
				repairPostgresTenantKeyCodec({ executor: fx.executor, profile: fx.profile }),
			).rejects.toThrow("codec repair injected failure (refuse_delete=D)");
			// Whole transaction rolled back: every control relation and the header are unchanged
			// (no canonical copy of L survives, the alias rows are all still present).
			expect(await fx.control()).toEqual(before);
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			// The transactional DISABLE TRIGGER was rolled back too: both named guards are enabled.
			expect(await permanenceTriggers(fx)).toEqual([
				{ tgname: `${fx.tables.names.admission}_refuse_delete`, tgenabled: "O" },
				{ tgname: `${fx.tables.names.barrier}_refuse_delete`, tgenabled: "O" },
			]);
		} finally {
			await fx
				.q(`DROP TRIGGER IF EXISTS ${injectTrigger} ON ${fx.tables.admission}`)
				.catch(() => undefined);
			await fx.q(`DROP FUNCTION IF EXISTS ${injectFn}()`).catch(() => undefined);
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"offline repair refuses two authority-bearing aliases atomically (profile stays repair_required)",
	async () => {
		const fx = await codecFixture();
		const C = "3333cccc-3333-4333-8333-33333333cccc";
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			await legacyRows(fx, ENR, async (run) => {
				await run(
					`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 3, 2), ($2, 4, NULL), ($3, 5, 4)`,
					[C.toUpperCase(), C, `{${C}}`],
				);
				// Authority alias 1: A + sticky B; authority alias 2: a sticky B without A.
				await run("COPY_A ", [C.toUpperCase(), { lifecycle_generation: 2 }]);
			});
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			const before = await fx.control();
			expect(
				await repairPostgresTenantKeyCodec({ executor: fx.executor, profile: fx.profile }),
			).toEqual({
				status: "refused",
				reason: "authority_collision",
			});
			expect(await fx.control()).toEqual(before);
			expect(await refusal(fx.authorize(ENR))).toMatchObject({ reason: "profile_mismatch" });
		} finally {
			await fx.close();
		}
	},
	60_000,
);

/** TEST-ONLY: one J row and one verifier-progress row for `tenant` (A-referential). */
async function controlEvidence(
	run: (text: string, values?: unknown[]) => Promise<unknown>,
	fx: Awaited<ReturnType<typeof codecFixture>>,
	tenant: string,
	key: string,
) {
	const digest = `sha256:${"c".repeat(64)}`;
	await run(
		`INSERT INTO ${fx.tables.controlReceipt} (tenant_id, idempotency_key, operation, actor_digest, request_digest,
  authority_epoch, lifecycle_generation, result_kind, result_digest, created_at)
VALUES ($1, $2, 'enroll', $3, $3, 'epoch-1', 1, 'enrolled', $3, '2026-11-14T00:00:00.000Z')`,
		[tenant, key, digest],
	);
	await run(
		`INSERT INTO ${fx.tables.verifierProgress} (tenant_id, authority_epoch, lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, h_revision, clean)
VALUES ($1, 'epoch-1', 1, 3, 'doc', 'p1', true, 2, false)`,
		[tenant],
	);
}

postgresTest(
	"C1 codec repair: alias J receipts and verifier progress are DELETED (never re-keyed); canonical ones kept",
	async () => {
		const fx = await codecFixture();
		const L = "1111aaaa-1111-4111-8111-11111111aaaa";
		const L_UP = L.toUpperCase();
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			await legacyRows(fx, ENR, async (run) => {
				await run(
					`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 7, 5)`,
					[L_UP],
				);
				await run("COPY_A ", [L_UP, { state: "building", lifecycle_generation: 5 }]);
				await run(`INSERT INTO ${fx.tables.hierarchyTenant} (tenant_id, revision) VALUES ($1, 3)`, [
					L_UP,
				]);
				await controlEvidence(run, fx, L_UP, "alias-key");
				await controlEvidence(run, fx, ENR, "canonical-key");
			});
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			const result = await repairPostgresTenantKeyCodec({
				executor: fx.executor,
				profile: fx.profile,
			});
			expect(result).toMatchObject({ status: "bound", codec: "uuid" });
			const state = await fx.control();
			// The rewritten tenant has neither J nor progress under ANY spelling; the untouched
			// canonical tenant keeps both exactly.
			expect(state.j).toEqual([
				{ tenant_id: ENR, idempotency_key: "canonical-key", operation: "enroll" },
			]);
			expect(state.progress).toEqual([{ tenant_id: ENR, pass: 3 }]);
			expect(state.a.map((row) => row.tenant_id).sort()).toEqual([L, ENR].sort());
			// The permanence triggers are re-enabled after the commit.
			expect(await permanenceTriggers(fx)).toEqual([
				{ tgname: `${fx.tables.names.admission}_refuse_delete`, tgenabled: "O" },
				{ tgname: `${fx.tables.names.barrier}_refuse_delete`, tgenabled: "O" },
			]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"C1 codec repair refuses incomplete_inventory atomically for an unreconcilable J or progress key",
	async () => {
		for (const relation of ["controlReceipt", "verifierProgress"] as const) {
			const fx = await codecFixture();
			try {
				expect(await fx.seed(ENR)).toBe("applied");
				expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
				await legacyRows(fx, ENR, async (run) => {
					// TEST-ONLY: J/progress under an alias spelling that has NO authority (A) row:
					// the A-referential constraint is dropped to plant the unreconcilable key.
					const fk = await fx.q(
						`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`,
						[fx.tables[relation]],
					);
					for (const row of fk)
						await run(
							`ALTER TABLE ${fx.tables[relation]} DROP CONSTRAINT ${JSON.stringify(row.conname)}`,
						);
					if (relation === "controlReceipt")
						await controlEvidence(
							async (text, values) => {
								if (text.includes(fx.tables.verifierProgress)) return;
								return run(text, values);
							},
							fx,
							ENR_UPPER,
							"orphan",
						);
					else
						await controlEvidence(
							async (text, values) => {
								if (text.includes(fx.tables.controlReceipt)) return;
								return run(text, values);
							},
							fx,
							ENR_UPPER,
							"orphan",
						);
				});
				expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
				const before = await fx.control();
				expect({
					relation,
					result: await repairPostgresTenantKeyCodec({
						executor: fx.executor,
						profile: fx.profile,
					}),
				}).toEqual({ relation, result: { status: "refused", reason: "incomplete_inventory" } });
				expect(await fx.control()).toEqual(before);
			} finally {
				await fx.close();
			}
		}
	},
	120_000,
);

postgresTest(
	"repair refuses incomplete inventory atomically: enrolled evidence under a non-authority alias",
	async () => {
		const fx = await codecFixture();
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			// TEST-ONLY legacy rows: a principal-generation fence written under an ALIAS spelling of
			// the (canonical) authority tenant. It is enrolled evidence that belongs to no authority key.
			await legacyRows(fx, ENR, async (run) => {
				await run(
					`INSERT INTO ${fx.tables.principalGeneration} (tenant_id, subject_type, subject_id, generation) VALUES ($1, 'user', 'u9', 3)`,
					[ENR_UPPER],
				);
			});
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			const before = await fx.control();
			expect(
				await repairPostgresTenantKeyCodec({ executor: fx.executor, profile: fx.profile }),
			).toEqual({ status: "refused", reason: "incomplete_inventory" });
			// No mutation at all: every control relation and the header are byte-identical.
			expect(await fx.control()).toEqual(before);
			expect(await refusal(fx.authorize(ENR))).toMatchObject({ reason: "profile_mismatch" });
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"repair refusals are atomic (incoherent, invalid key, nonuniform registry); rollback refuses a non-unbound header",
	async () => {
		const fx = await codecFixture();
		try {
			// TEST-ONLY legacy state with no admission: a sticky alias B (old binary's enrollment that
			// never wrote A). The migration rerun closes the profile.
			await fx.q(
				`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 2, 1)`,
				[ENR_UPPER],
			);
			await fx.migrate();
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			// Rollback refuses: the header records legacy authority (no A row exists).
			for (const migration of createHierarchyControlRollbackMigrations(fx.profile))
				await expect(fx.q(migration.sql)).rejects.toThrow("not unbound");
			const repair = () =>
				repairPostgresTenantKeyCodec({ executor: fx.executor, profile: fx.profile });
			let before = await fx.control();
			expect(await repair()).toEqual({ status: "refused", reason: "incoherent_authority" });
			expect(await fx.control()).toEqual(before);
			await fx.q(
				`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ('not-a-uuid', 0, NULL)`,
			);
			before = await fx.control();
			expect(await repair()).toEqual({ status: "refused", reason: "invalid_key" });
			expect(await fx.control()).toEqual(before);
			// A text-tenant family adopted into the uuid profile: the repair codec has no unanimous source.
			await fx.q(`CREATE TABLE "${fx.schema}".note (workspace_id text NOT NULL, id text NOT NULL,
  version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
			for (const migration of createResourceSharingMigrations(fx.noteDescriptor))
				await fx.q(migration.sql);
			before = await fx.control();
			expect(await repair()).toEqual({ status: "refused", reason: "registry_nonuniform" });
			expect(await fx.control()).toEqual(before);
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"protected writes: a flat alias spelling keeps its raw journal scope and replays; enrolled alias lookups/writes are refused",
	async () => {
		if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
		const schema = `rb_codec_p_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 4,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema} -c statement_timeout=5000`,
		});
		const executor = createPgExecutor(pool);
		const P = "4444dddd-4444-4444-8444-44444444dddd";
		const P_UPPER = P.toUpperCase();
		const actor = user("actor");
		const owner = user("owner");
		const descriptor = {
			resourceType: "document",
			table: "document",
			hierarchyControl: { schema },
			tenantColumn: "tenant_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "document",
			tenantSqlType: "uuid" as const,
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource(
					{ type: "document", id: String(row.id) },
					[{ type: "folder", id: String(row.parent_id) }],
					{ title: row.title },
				),
		};
		try {
			await executor.query(`CREATE SCHEMA ${schema}`);
			await executor.query(
				"CREATE TABLE document (tenant_id uuid NOT NULL, id text NOT NULL, version text NOT NULL, title text NOT NULL, parent_id text NOT NULL DEFAULT 'folder-a', PRIMARY KEY (tenant_id, id))",
			);
			await executor.query(
				"CREATE TABLE identity_projection (tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user', groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, id))",
			);
			for (const migration of createResourceSharingMigrations(descriptor))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "protected" }),
			);
			const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore: { schema, tablePrefix: "rolebook" },
				profiles: [profile],
			}))
				await executor.query(migration.sql);
			const store = createPostgresPolicyStore({ executor, schema });
			const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createPostgresPolicyFence({ schema }),
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy: definePolicy({
						...protectedWritePolicy,
						resources: {
							folder: { actions: ["read"] },
							document: { ...protectedWritePolicy.resources.document, parent: "folder" },
						},
						roles: {
							...protectedWritePolicy.roles,
							owner: {
								scope: "document",
								rules: [{ effect: "allow", permission: "document:update" }],
							},
						},
					} as never),
					resources: {
						document: {
							adapter,
							ownershipRole: "owner",
							memberRoles: { editor: "editor", blocked: "blocked", title_editor: "title_editor" },
							actions: { update: "document:update" },
							management: {
								members: "document:update",
								invitations: "document:update",
								ownership: "document:update",
							},
						},
					},
				}),
				policyStore: store,
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity must not be used");
					},
					async matchesInvitationRecipient() {
						throw new Error("External identity must not be used");
					},
				},
				invitationTokens: createHmacInvitationTokens(invitationKey),
			});
			const authority = createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "test-epoch",
				journalPrefix: "protected",
				maxLifetimeMs: 10_000,
			});
			// A flat uuid tenant used through its UPPERCASE spelling: identity rows are raw-keyed.
			const id = crypto.randomUUID();
			await executor.query("INSERT INTO document VALUES ($1, $2, '1', 'before')", [P_UPPER, id]);
			await executor.query(
				"INSERT INTO identity_projection VALUES ($1, 'owner', true, 1, '[]', NULL), ($1, 'actor', true, 1, $2::text::jsonb, NULL)",
				[
					P_UPPER,
					JSON.stringify([
						{
							subject: actor,
							role: "editor",
							scope: { resource: { type: "document", id }, appliesTo: "self" },
						},
					]),
				],
			);
			expect(
				await adapter.initializeResource({
					tenantId: P_UPPER,
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: new Date(),
				}),
			).toBe("applied");
			const incarnationId = String(
				(
					await executor.query(
						"SELECT incarnation_id FROM document_rolebook_owner WHERE resource_id = $1",
						[id],
					)
				).rows[0]?.incarnation_id,
			);
			const intent = {
				resource: { type: "document" as const, id },
				action: "update",
				incarnationId,
				idempotencyKey: crypto.randomUUID(),
				payload: { title: "after" },
				postVersion: "2",
			};
			const update = async (guard: ProtectedUpdateGuard) => {
				const result = await guard.executor.query(
					"UPDATE document SET version = '2', title = $1 WHERE tenant_id = $2::uuid AND id = $3 AND version = $4",
					[
						(guard.payload as { title: string }).title,
						P_UPPER,
						guard.resource.ref.id,
						guard.resourceVersion,
					],
				);
				expect(result.rowCount).toBe(1);
				return { version: "2" };
			};
			const aliasScope = authority.forScope({ tenantId: P_UPPER, actor });
			const first = await aliasScope.withAuthorizedTransaction(intent, update);
			expect(first.status).toBe("committed");
			const second = await aliasScope.withAuthorizedTransaction(intent, async () => {
				throw new Error("must not replay callback");
			});
			expect(second).toMatchObject({ status: "replayed", receipt: first.receipt });
			// The journal scope is the caller's raw spelling: replay under it, nothing under another.
			expect(await aliasScope.lookupReceipt(intent)).toEqual(first.receipt);
			expect(
				await authority.forScope({ tenantId: P, actor }).lookupReceipt(intent),
			).toBeUndefined();
			// Enroll the canonical tenant: the alias spelling is now refused before any journal read.
			const hierarchy = createPostgresHierarchyStore({
				executor,
				profile,
				policyStore: { schema, tablePrefix: "rolebook" },
			});
			expect(
				await hierarchy.enroll(
					hierarchyTypeGraph({
						tenant_admin: { actions: ["root_create"] },
						document: { actions: ["read"] },
					}),
					{
						tenantId: P,
						authorityEpoch: "epoch-1",
						configurationGeneration: "config-1",
						policyGeneration: String((await store.readActivePointer()).generation),
						tenantRolesRevision: "0",
						enrolledTypes: ["document"],
						bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
					},
				),
			).toMatchObject({ status: "enrolled" });
			const lookup = await refusal(aliasScope.lookupReceipt(intent));
			expect(lookup).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			expect(isTenantKeyNoncanonical(lookup)).toBe(true);
			let called = false;
			const write = await refusal(
				aliasScope.withAuthorizedTransaction(
					{ ...intent, idempotencyKey: crypto.randomUUID() },
					async () => {
						called = true;
						return { version: "3" };
					},
				),
			);
			expect(isTenantKeyNoncanonical(write)).toBe(true);
			expect(called).toBe(false);
			// C2-R1: the canonical spelling is not an alias, but its tenant is now enrolled and this
			// protected adapter has no private C2 admission port (no inherited read configuration):
			// every enrolled receipt route refuses `enrolled` before any journal read, so neither the
			// alias-spelled flat-era receipt nor an absence is disclosed under the canonical spelling.
			const canonical = authority.forScope({ tenantId: P, actor });
			await expect(canonical.lookupReceipt(intent)).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "enrolled",
			});
			await expect(
				canonical.withAuthorizedTransaction(intent, async () => {
					called = true;
					return { version: "3" };
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			expect(called).toBe(false);
			// The flat-era receipt row itself is untouched (closed, not removed).
			expect(
				(
					await executor.query(
						"SELECT count(*)::int AS n FROM protected_receipt_v1 WHERE scope_id = $1",
						[P_UPPER],
					)
				).rows[0],
			).toEqual({ n: 1 });
		} finally {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
			await pool.end();
		}
	},
	90_000,
);

/** C0-2 race helpers: a dedicated session, and "is a session of this test waiting on `relation`". */
function rawSession(schema: string, defaultIsolation?: "repeatable read") {
	const session = new Bun.SQL({ url: postgresTestUrl as string, max: 1 });
	// The migration runner's session shape: the fixture schema on search_path (unqualified
	// family binding table), optionally a REPEATABLE READ session default.
	const ready = (async () => {
		await session.unsafe(`SET search_path TO "${schema}", pg_catalog`);
		if (defaultIsolation)
			await session.unsafe(
				`SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL ${defaultIsolation.toUpperCase()}`,
			);
	})();
	return { session, ready };
}

async function waitUntilBlockedOn(
	fx: Awaited<ReturnType<typeof codecFixture>>,
	relation: string,
): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const [row] = await fx.q(
			`SELECT count(*)::int AS n FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND relation = to_regclass($1) AND NOT granted`,
			[relation],
		);
		if (Number(row?.n) > 0) return;
		await Bun.sleep(25);
	}
	throw new Error(`no session became blocked on ${relation}`);
}

/**
 * C0-2 exact registry wait proof: the
 * DEDICATED migrator backend itself is waiting for `ShareRowExclusiveLock` on the descriptor
 * registry, ungranted, while the holder backend holds a granted `ShareLock` (T0) on the same
 * relation. A relation-only or mode-agnostic observation is not accepted.
 */
async function waitUntilMigratorWaitsOnRegistry(
	fx: Awaited<ReturnType<typeof codecFixture>>,
	pids: { readonly migrator: number; readonly holder: number },
): Promise<void> {
	const relation = fx.tables.descriptorProfile;
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const waiting = await fx.q(
			`SELECT 1 FROM pg_locks WHERE pid = $1 AND relation = to_regclass($2)
  AND mode = 'ShareRowExclusiveLock' AND NOT granted`,
			[pids.migrator, relation],
		);
		if (waiting.length === 1) {
			const held = await fx.q(
				`SELECT 1 FROM pg_locks WHERE pid = $1 AND relation = to_regclass($2)
  AND mode = 'ShareLock' AND granted`,
				[pids.holder, relation],
			);
			expect(held).toHaveLength(1);
			return;
		}
		await Bun.sleep(25);
	}
	throw new Error(
		`migrator ${pids.migrator} never waited for ShareRowExclusiveLock on ${relation}`,
	);
}

const backendPid = async (session: Bun.SQL) =>
	Number((await session.unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid);

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

postgresTest(
	"C0-2: session default REPEATABLE READ — codec INSTALL waiting on T0 sees an admission committed during the wait (repair_required, never unbound)",
	async () => {
		const fx = await codecFixture();
		const holder = rawSession(fx.schema);
		const migrator = rawSession(fx.schema, "repeatable read");
		const release = deferred();
		try {
			await migrator.ready;
			// Both sessions are pinned (max 1): the backend PIDs below are the ones that run the race.
			const pids = {
				migrator: await backendPid(migrator.session),
				holder: await backendPid(holder.session),
			};
			expect(pids.migrator).not.toBe(pids.holder);
			expect(await fx.seed(ENR)).toBe("applied");
			// TEST-ONLY pre-codec schema: the header relation does not exist yet (first install).
			await fx.q(`DROP TABLE ${fx.tables.tenantKeyCodec}`);
			const guard = JSON.stringify(`${fx.tables.names.admission}_codec_guard`);
			// An OLD binary's enrollment (no header CAS) holding registry T0 SHARE, as enrollment does.
			const locked = deferred();
			const enrolled = holder.session.begin(async (tx) => {
				await tx.unsafe(`LOCK TABLE ${fx.tables.descriptorProfile} IN SHARE MODE`);
				await tx.unsafe(`ALTER TABLE ${fx.tables.admission} DISABLE TRIGGER ${guard}`);
				await tx.unsafe(
					`UPDATE ${fx.tables.barrier} SET revision = 1, enrollment_lifecycle = 1 WHERE tenant_id = '${ENR}'`,
				);
				await tx.unsafe(
					`INSERT INTO ${fx.tables.admission} (tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor,
  configuration_generation, policy_generation, tenant_roles_revision, enrolled_types, bootstrap_type, bootstrap_id, bootstrap_incarnation)
VALUES ('${ENR}', 'building', 1, 'e', 1, 'c', 0, 0, '["doc"]', 'tenant_admin', 'admin', '1')`,
				);
				await tx.unsafe(`ALTER TABLE ${fx.tables.admission} ENABLE TRIGGER ${guard}`);
				// T0 held and the admission written (uncommitted): only now may the migrator start.
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			const step = createHierarchyControlMigrations(fx.profile).find((candidate) =>
				candidate.name.endsWith(fx.tables.tenantKeyCodec),
			);
			if (!step) throw new Error("codec step");
			// The runner's exact prefix, on a session whose default isolation is REPEATABLE READ.
			const install = migrator.session.unsafe(`SET LOCAL lock_timeout = '30000ms';\n${step.sql}`);
			const installed = install.then(
				() => "ok",
				(error: unknown) => error,
			);
			await waitUntilMigratorWaitsOnRegistry(fx, pids);
			release.resolve();
			await enrolled;
			expect(await installed).toBe("ok");
			// The post-T0 inspection saw the committed admission: the profile is closed.
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
		} finally {
			release.resolve();
			await holder.session.close();
			await migrator.session.close();
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"C0-2: session default REPEATABLE READ — descriptor ADOPTION waiting on T0 refuses an admission committed during the wait",
	async () => {
		const fx = await codecFixture();
		const holder = rawSession(fx.schema);
		const migrator = rawSession(fx.schema, "repeatable read");
		const release = deferred();
		try {
			await migrator.ready;
			// Both sessions are pinned (max 1): the backend PIDs below are the ones that run the race.
			const pids = {
				migrator: await backendPid(migrator.session),
				holder: await backendPid(holder.session),
			};
			expect(pids.migrator).not.toBe(pids.holder);
			expect(await fx.seed(ENR)).toBe("applied");
			await fx.q(`CREATE TABLE "${fx.schema}".note (workspace_id text NOT NULL, id text NOT NULL,
  version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
			const steps = createResourceSharingMigrations(fx.noteDescriptor);
			const binding = steps.find((candidate) =>
				candidate.name.endsWith(":hierarchy-control-binding"),
			);
			if (!binding) throw new Error("binding step");
			for (const candidate of steps) if (candidate !== binding) await fx.q(candidate.sql);
			// A first enrollment (header CAS + A) holding registry T0 SHARE until released.
			const locked = deferred();
			const enrolled = holder.session.begin(async (tx) => {
				await tx.unsafe(`LOCK TABLE ${fx.tables.descriptorProfile} IN SHARE MODE`);
				await tx.unsafe(
					`UPDATE ${fx.tables.tenantKeyCodec} SET state = 'bound', codec = 'uuid' WHERE state = 'unbound'`,
				);
				await tx.unsafe(
					`UPDATE ${fx.tables.barrier} SET revision = 1, enrollment_lifecycle = 1 WHERE tenant_id = '${ENR}'`,
				);
				await tx.unsafe(
					`INSERT INTO ${fx.tables.admission} (tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor,
  configuration_generation, policy_generation, tenant_roles_revision, enrolled_types, bootstrap_type, bootstrap_id, bootstrap_incarnation)
VALUES ('${ENR}', 'building', 1, 'e', 1, 'c', 0, 0, '["doc"]', 'tenant_admin', 'admin', '1')`,
				);
				// T0 held and the admission written (uncommitted): only now may the migrator start.
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			const adoption = migrator.session
				.unsafe(`SET LOCAL lock_timeout = '30000ms';\n${binding.sql}`)
				.then(
					() => new Error("adoption must refuse"),
					(error: unknown) => error,
				);
			await waitUntilMigratorWaitsOnRegistry(fx, pids);
			release.resolve();
			await enrolled;
			expect(String((await adoption) as Error)).toContain("already has admitted tenants");
			// Nothing registered behind the admission: the registry still holds only the uuid family.
			expect(
				(await fx.q(`SELECT sharing_table_prefix FROM ${fx.tables.descriptorProfile}`)).map(
					(row) => row.sharing_table_prefix,
				),
			).toEqual([fx.descriptor.sharingTablePrefix]);
		} finally {
			release.resolve();
			await holder.session.close();
			await migrator.session.close();
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"C0-2: repair locks registry → header → B: a header-read-then-B store transaction completes, repair then binds (no lock cycle, no deadlock abort)",
	async () => {
		const fx = await codecFixture();
		const store = rawSession(fx.schema);
		const L = "7777aaaa-7777-4777-8777-77777777aaaa";
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			await legacyRows(fx, ENR, async (run) => {
				await run(
					`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 3, 2)`,
					[L.toUpperCase()],
				);
				await run("COPY_A ", [L.toUpperCase(), { lifecycle_generation: 2 }]);
			});
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			// Store-like transaction: reads the codec header (as every store attempt does) and then,
			// only after repair is waiting, reaches B.
			const headerRead = deferred();
			const proceed = deferred();
			const storeTx = store.session.begin(async (tx) => {
				await tx.unsafe(`SELECT state FROM ${fx.tables.tenantKeyCodec}`);
				headerRead.resolve();
				await proceed.promise;
				await tx.unsafe(
					`SELECT revision FROM ${fx.tables.barrier} WHERE tenant_id = '${ENR}' FOR SHARE`,
				);
				return "store-committed";
			});
			await headerRead.promise;
			const repaired = repairPostgresTenantKeyCodec({ executor: fx.executor, profile: fx.profile });
			// Repair now waits on the header (held by the store transaction's read).
			await waitUntilBlockedOn(fx, fx.tables.tenantKeyCodec);
			// Repair holds no B lock yet, so the store transaction's B read proceeds and it commits.
			proceed.resolve();
			expect(await storeTx).toBe("store-committed");
			expect(await repaired).toMatchObject({ status: "bound", codec: "uuid" });
			expect(await fx.header()).toEqual([{ state: "bound", codec: "uuid" }]);
			expect(await permanenceTriggers(fx)).toEqual([
				{ tgname: `${fx.tables.names.admission}_refuse_delete`, tgenabled: "O" },
				{ tgname: `${fx.tables.names.barrier}_refuse_delete`, tgenabled: "O" },
			]);
		} finally {
			await store.session.close();
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"M2 merge-only matrix: canonical authority + inert alias B (authority preserved), canonical + alias inert B, alias-only inert B — merged at max+1, no admission created",
	async () => {
		const fx = await codecFixture();
		const X = "8888bbbb-8888-4888-8888-88888888bbbb";
		try {
			expect(await fx.seed(ENR)).toBe("applied");
			expect(await fx.seed(FLAT)).toBe("applied");
			expect(await fx.enroll(ENR)).toMatchObject({ status: "enrolled" });
			const admissionBefore = (await fx.control()).a;
			await legacyRows(fx, ENR, async (run) => {
				await run(
					`INSERT INTO ${fx.tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES
  ($1, 5, NULL), ($2, 9, NULL), ($3, 4, NULL)`,
					[ENR_UPPER, FLAT_UPPER, X.toUpperCase()],
				);
			});
			expect(await fx.header()).toEqual([{ state: "repair_required", codec: null }]);
			const result = await repairPostgresTenantKeyCodec({
				executor: fx.executor,
				profile: fx.profile,
			});
			expect(result).toMatchObject({ status: "bound", codec: "uuid", rewritten: [] });
			expect(
				result.status === "bound"
					? [...result.merged].sort((a, b) => (a.to < b.to ? -1 : 1))
					: undefined,
			).toEqual(
				[
					// (a) canonical authority ENR + inert alias: merged, authority NOT demoted.
					{ from: [ENR_UPPER], to: ENR },
					// (b) canonical flat B + inert alias.
					{ from: [FLAT_UPPER], to: FLAT },
					// (c) alias-only inert B.
					{ from: [X.toUpperCase()], to: X },
				].sort((a, b) => (a.to < b.to ? -1 : 1)),
			);
			const state = await fx.control();
			expect(state.b).toEqual(
				[
					{ tenant_id: ENR, revision: "6", sticky: "1" },
					{ tenant_id: FLAT, revision: "10", sticky: null },
					{ tenant_id: X, revision: "5", sticky: null },
				].sort((a, b) => (a.tenant_id < b.tenant_id ? -1 : 1)),
			);
			// No admission created or changed: the canonical authority keeps its exact A row.
			expect(state.a).toEqual(admissionBefore);
			expect(state.header).toEqual([{ state: "bound", codec: "uuid" }]);
			expect(await permanenceTriggers(fx)).toEqual([
				{ tgname: `${fx.tables.names.admission}_refuse_delete`, tgenabled: "O" },
				{ tgname: `${fx.tables.names.barrier}_refuse_delete`, tgenabled: "O" },
			]);
		} finally {
			await fx.close();
		}
	},
	60_000,
);
