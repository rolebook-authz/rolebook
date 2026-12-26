/**
 * PROVISIONAL ROLEBOOK-74 governance SQL-store FOUNDATION tests on a real PostgreSQL server
 * (ROLEBOOK_POSTGRES_TEST_URL). Rows are produced and judged by the actual pure foundation; every
 * suite runs in its own throwaway schema. Two pooled connections drive the interleavings. A thin
 * pool wrapper is used in exactly two places — to simulate a regressing `clock_timestamp()` and a
 * corrupt read — because a real server can produce neither under the admitted schema; it forwards
 * every other statement unchanged. These prove storage constraints and races only, not
 * authorization.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { canonicalGovernanceFoundationJson } from "../../sharing/src/governance-foundation-capture.js";
import {
	GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING,
	GOVERNANCE_FOUNDATION_SCHEMA,
} from "../../sharing/src/governance-foundation-schema.js";
import {
	createGovernanceFoundationRequest,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	governanceFoundationConsentStanding,
	insertGovernanceFoundationOutcome,
	readGovernanceFoundationClock,
	reconstructGovernanceFoundationOwnerConsent,
} from "../../sharing/src/governance-foundation-state.js";
import type { GovernanceFoundationRequest } from "../../sharing/src/governance-foundation-types.js";
import {
	applyPostgresGovernanceMigrations,
	assertPostgresGovernanceSchema,
	createPostgresGovernanceMigrations,
	PostgresGovernanceSchemaError,
	postgresGovernanceTableNames,
} from "../src/governance-migrations.js";
import {
	admitPostgresGovernanceRequest,
	openPostgresGovernanceStoreSession,
	PostgresGovernanceClockUnavailableError,
	resolvePostgresGovernanceExpiry,
	type PostgresGovernanceAdmissionGate,
	type PostgresGovernanceOutcomeRow,
	type PostgresGovernanceStoreSession,
} from "../src/governance-store.js";
import { createPgExecutor, type PgPoolSource } from "../src/pg-executor.js";
import {
	isRetryableSerializationError,
	withSerializableRetry,
	type ParameterizedSqlExecutor,
} from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

const TENANT = "t1";
const EPOCH = "epoch-1";
const PAIR = {
	policyRevision: "p7",
	tenantRoleRevision: "tr-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "g3",
};
const OWEN = { type: "user", id: "owen" };
const BOB = { type: "user", id: "bob" };
const ALICE = { type: "user", id: "alice" };
const CAROL = { type: "user", id: "carol" };
const PREFIX = "g";

function payload(kind: "grant" | "transfer") {
	const common = {
		version: "rolebook.governance.request/1",
		tenantId: TENANT,
		resource: { type: "project", id: "p1", incarnation: "inc-1" },
		target: { ...BOB },
	};
	return kind === "grant"
		? {
				...common,
				command: "grantRole",
				role: "editor",
				expiresAt: null,
				prior: { kind: "absent" },
			}
		: {
				...common,
				command: "transferOwnership",
				formerOwner: { mode: "role", role: "editor" },
				prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
			};
}

function foundationRequest(
	requestId: string,
	deadline: number,
	kind: "owner" | "sponsor" | "grant" = "grant",
): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId,
		executionKey: `ek-${requestId}`,
		requester: kind === "owner" ? OWEN : ALICE,
		payload: payload(kind === "grant" ? "grant" : "transfer"),
		policyRolePair: PAIR,
		threshold: 1,
		deadline,
		restoreEpoch: EPOCH,
		...(kind === "owner"
			? {
					ownerAuthorization: {
						now: readGovernanceFoundationClock(() => deadline - 1),
						eligibility: "eligible",
						guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
					},
				}
			: {}),
	});
	if (!result.ok) throw new Error("fixture request refused");
	return result.request;
}

function requestRow(request: GovernanceFoundationRequest) {
	return {
		tenant_id: request.tenantId,
		request_id: request.requestId,
		requester_type: request.requester.type,
		requester_id: request.requester.id,
		command: request.payload.command,
		payload_json: canonicalGovernanceFoundationJson(request.payload),
		payload_digest: request.payloadDigest,
		resource_type: request.payload.resource.type,
		resource_id: request.payload.resource.id,
		resource_incarnation: request.payload.resource.incarnation,
		prior_witness_json: canonicalGovernanceFoundationJson(request.payload.prior),
		policy_revision: PAIR.policyRevision,
		tenant_role_revision: PAIR.tenantRoleRevision,
		governance_rule_id: PAIR.governanceRuleId,
		governance_rule_revision: PAIR.governanceRuleRevision,
		threshold: request.threshold,
		deadline: request.deadline,
		restore_epoch: request.restoreEpoch,
		execution_key: request.execution?.executionKey ?? "",
	};
}

function consentRow(request: GovernanceFoundationRequest) {
	const consent = request.ownerConsent;
	if (!consent) throw new Error("fixture");
	return {
		tenant_id: consent.tenantId,
		request_id: consent.requestId,
		payload_digest: consent.payloadDigest,
		resource_type: consent.resource.type,
		resource_id: consent.resource.id,
		resource_incarnation: consent.resource.incarnation,
		owner_type: consent.owner.type,
		owner_id: consent.owner.id,
		ownership_revision: consent.ownershipRevision,
		policy_revision: PAIR.policyRevision,
		tenant_role_revision: PAIR.tenantRoleRevision,
		governance_rule_id: PAIR.governanceRuleId,
		governance_rule_revision: PAIR.governanceRuleRevision,
	};
}

function approvalRow(
	request: GovernanceFoundationRequest,
	approver = CAROL,
	decision: "approve" | "reject" = "approve",
) {
	return {
		tenant_id: request.tenantId,
		request_id: request.requestId,
		approver_type: approver.type,
		approver_id: approver.id,
		decision,
		payload_digest: request.payloadDigest,
		policy_revision: PAIR.policyRevision,
		tenant_role_revision: PAIR.tenantRoleRevision,
		governance_rule_id: PAIR.governanceRuleId,
		governance_rule_revision: PAIR.governanceRuleRevision,
		principal_digest: "c".repeat(64),
	};
}

function outcomeRow(
	request: GovernanceFoundationRequest,
	attempt: number,
	kind: "receipt" | "void",
): PostgresGovernanceOutcomeRow {
	return {
		tenant_id: request.tenantId,
		execution_key: request.execution?.executionKey ?? "",
		attempt,
		kind,
		request_id: request.requestId,
		payload_digest: request.payloadDigest,
	};
}

const admitted: PostgresGovernanceAdmissionGate = { admit: async () => ({ epoch: EPOCH }) };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Forwards a real pool; `rewrite` may replace a statement's result. Used only where noted. */
function interceptingPool(
	pool: Pool,
	rewrite: (sql: string, rows: Record<string, unknown>[]) => Record<string, unknown>[],
): PgPoolSource {
	return {
		async connect() {
			const client = await pool.connect();
			return {
				async query(sql: string, values?: unknown[]) {
					const result = await client.query(sql, values);
					return {
						rows: rewrite(sql, result.rows),
						rowCount: result.rowCount,
						command: result.command,
					};
				},
				release: (error?: Error | boolean) => client.release(error),
			};
		},
	};
}

const suite = postgresTestUrl ? describe : describe.skip;
suite("governance SQL store on PostgreSQL", () => {
	const schema = `gov_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({ connectionString: postgresTestUrl, max: 6 });
	const executor = createPgExecutor(pool);
	const second = createPgExecutor(pool);
	const options = { schema, tablePrefix: PREFIX };
	const inSession = <T>(
		work: (session: PostgresGovernanceStoreSession) => Promise<T>,
		target: ParameterizedSqlExecutor = executor,
		attempts = 3,
	) =>
		withSerializableRetry(
			target,
			async (tx) => work(await openPostgresGovernanceStoreSession(tx, options)),
			{ attempts },
		);
	const dbNow = async () =>
		Number(
			(
				await executor.query(
					"SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now",
				)
			).rows[0]?.now,
		);
	const extraSchemas: string[] = [];

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await withSerializableRetry(executor, (tx) => applyPostgresGovernanceMigrations(tx, options));
	});
	afterAll(async () => {
		try {
			for (const name of [schema, ...extraSchemas])
				await executor.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	test("migration is idempotent, leaves no reference objects, and mirrors the foundation schema", async () => {
		await withSerializableRetry(executor, (tx) => applyPostgresGovernanceMigrations(tx, options));
		const names = postgresGovernanceTableNames(PREFIX);
		const tables = {
			governance_request: names.request,
			governance_approval: names.approval,
			governance_owner_consent: names.consent,
			governance_outcome: names.outcome,
		} as const;
		for (const [spec, table] of Object.entries(tables) as [keyof typeof tables, string][]) {
			const columns = (
				await executor.query<{ attname: string }>(
					`SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
					[`${schema}.${table}`],
				)
			).rows.map((row) => row.attname);
			expect(columns).toEqual([...GOVERNANCE_FOUNDATION_SCHEMA[spec].columns]);
			const pk = (
				await executor.query<{ attname: string }>(
					`SELECT a.attname FROM pg_index x CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
 JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
 WHERE x.indrelid = $1::regclass AND x.indisprimary ORDER BY k.ord`,
					[`${schema}.${table}`],
				)
			).rows.map((row) => row.attname);
			expect(pk).toEqual([...GOVERNANCE_FOUNDATION_SCHEMA[spec].primaryKey]);
		}
		const receipt = (
			await executor.query<{ indexdef: string }>(
				`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`,
				[schema, names.outcomeOneReceipt],
			)
		).rows[0]?.indexdef;
		expect(receipt).toContain("UNIQUE INDEX");
		expect(receipt).toContain("(tenant_id, execution_key)");
		expect(receipt).toContain("WHERE (kind = 'receipt'::text)");
		const temp = (
			await executor.query(
				`SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'g_governance%' AND relpersistence = 't'`,
			)
		).rows[0]?.n;
		expect(temp).toBe(0);
		const everything = (
			await executor.query<{ ddl: string }>(
				`SELECT string_agg(pg_get_constraintdef(oid), ' ') AS ddl FROM pg_constraint WHERE connamespace = $1::regnamespace`,
				[schema],
			)
		).rows[0]?.ddl;
		expect(/accept|recipient/i.test(everything ?? "")).toBe(false);
	});

	test("exact admission refuses every kind of drift", async () => {
		const drifts: [
			string,
			(s: string, n: ReturnType<typeof postgresGovernanceTableNames>) => string[],
		][] = [
			["missing receipt index", (s, n) => [`DROP INDEX ${s}.${n.outcomeOneReceipt}`]],
			[
				"non-partial receipt index",
				(s, n) => [
					`DROP INDEX ${s}.${n.outcomeOneReceipt}`,
					`CREATE UNIQUE INDEX ${n.outcomeOneReceipt} ON ${s}.${n.outcome} (tenant_id, execution_key)`,
				],
			],
			["extra column", (s, n) => [`ALTER TABLE ${s}.${n.request} ADD COLUMN note text`]],
			["extra index", (s, n) => [`CREATE INDEX extra_idx ON ${s}.${n.approval} (decision)`]],
			["weakened check", (s, n) => [`ALTER TABLE ${s}.${n.outcome} DROP CONSTRAINT kind_closed`]],
			[
				"widened check",
				(s, n) => [
					`ALTER TABLE ${s}.${n.outcome} DROP CONSTRAINT kind_closed`,
					`ALTER TABLE ${s}.${n.outcome} ADD CONSTRAINT kind_closed CHECK (kind IN ('receipt', 'void', 'claim'))`,
				],
			],
			[
				"trigger",
				(s, n) => [
					`CREATE FUNCTION ${s}.noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
					`CREATE TRIGGER t BEFORE UPDATE ON ${s}.${n.consent} FOR EACH ROW EXECUTE FUNCTION ${s}.noop()`,
				],
			],
			["row level security", (s, n) => [`ALTER TABLE ${s}.${n.request} ENABLE ROW LEVEL SECURITY`]],
			["rule", (s, n) => [`CREATE RULE r AS ON UPDATE TO ${s}.${n.approval} DO INSTEAD NOTHING`]],
			["unlogged", (s, n) => [`ALTER TABLE ${s}.${n.outcome} SET UNLOGGED`]],
			[
				"kind in the attempt key",
				(s, n) => [
					`ALTER TABLE ${s}.${n.outcome} DROP CONSTRAINT ${n.outcome}_pk`,
					`ALTER TABLE ${s}.${n.outcome} ADD CONSTRAINT ${n.outcome}_pk PRIMARY KEY (tenant_id, execution_key, attempt, kind)`,
				],
			],
		];
		let index = 0;
		for (const [label, drift] of drifts) {
			const s = `${schema}_d${index++}`;
			extraSchemas.push(s);
			await executor.query(`CREATE SCHEMA ${s}`);
			for (const statement of createPostgresGovernanceMigrations({
				schema: s,
				tablePrefix: PREFIX,
			}))
				await executor.query(statement);
			for (const statement of drift(s, postgresGovernanceTableNames(PREFIX)))
				await executor.query(statement);
			await expect(
				withSerializableRetry(executor, (tx) =>
					applyPostgresGovernanceMigrations(tx, { schema: s, tablePrefix: PREFIX }),
				),
				label,
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			await expect(
				withSerializableRetry(executor, async (tx) =>
					openPostgresGovernanceStoreSession(tx, { schema: s, tablePrefix: PREFIX }),
				),
				label,
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
		}
		const empty = `${schema}_empty`;
		extraSchemas.push(empty);
		await executor.query(`CREATE SCHEMA ${empty}`);
		await expect(
			withSerializableRetry(executor, async (tx) =>
				openPostgresGovernanceStoreSession(tx, { schema: empty, tablePrefix: PREFIX }),
			),
		).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
		expect(() =>
			createPostgresGovernanceMigrations({ schema: "Bad-Schema", tablePrefix: PREFIX }),
		).toThrow("schema");
		expect(() => postgresGovernanceTableNames("bad prefix")).toThrow("prefix");
		// The longest prefix whose derived names all fit PostgreSQL's 63 bytes.
		const longest = Object.values(postgresGovernanceTableNames("a".repeat(30)));
		expect(Math.max(...longest.map((name) => name.length))).toBe(63);
		expect(() => postgresGovernanceTableNames("a".repeat(31))).toThrow("at most 30 characters");
	});

	test("SQL constraints themselves refuse a second receipt, an unknown kind and a codeless refusal", async () => {
		const names = postgresGovernanceTableNames(PREFIX);
		const request = foundationRequest("raw-1", (await dbNow()) + 60_000);
		await inSession((session) => session.insertRequest(requestRow(request)));
		const insert = (attempt: number, kind: string) =>
			executor.query(`INSERT INTO ${schema}.${names.outcome} VALUES ($1, $2, $3, $4, $5, $6)`, [
				TENANT,
				"ek-raw-1",
				attempt,
				kind,
				"raw-1",
				request.payloadDigest,
			]);
		await insert(0, "receipt");
		await expect(insert(1, "receipt")).rejects.toThrow(/one_receipt/);
		await expect(insert(0, "void")).rejects.toThrow(/_pk/);
		await expect(insert(2, "claim")).rejects.toThrow(/kind_closed/);
		await expect(
			executor.query(
				`UPDATE ${schema}.${names.request} SET status = 'refused' WHERE request_id = 'raw-1'`,
			),
		).rejects.toThrow(/refusal_iff_refused/);
	});

	test("request rows are immutable; CAS touches only status columns and losers write nothing", async () => {
		const request = foundationRequest("req-immutable", (await dbNow()) + 60_000);
		expect((await inSession((session) => session.insertRequest(requestRow(request)))).status).toBe(
			"inserted",
		);
		expect(
			await inSession((session) =>
				session.insertRequest({
					...requestRow(request),
					threshold: 0,
					resource_incarnation: "inc-9",
				}),
			),
		).toEqual({ status: "conflict" });
		const read = await inSession((session) => session.readRequest(TENANT, request.requestId));
		if (read.status !== "present") throw new Error("missing");
		expect([read.row.threshold, read.row.resource_incarnation, read.row.cas_revision]).toEqual([
			1,
			"inc-1",
			0,
		]);
		const transition = (
			expectedRevision: number,
			to: "sealed" | "cancelled" | "applied" | "open" | "refused",
			refusalCode?: "EXPIRED",
		) =>
			inSession((session) =>
				session.transitionRequest({
					tenantId: TENANT,
					requestId: request.requestId,
					expectedRevision,
					to,
					...(refusalCode ? { refusalCode } : {}),
				}),
			);
		expect(await transition(0, "applied")).toEqual({ status: "conflict" });
		expect(await transition(0, "open")).toEqual({ status: "conflict" });
		const sealed = await transition(0, "sealed");
		if (sealed.status !== "updated") throw new Error("seal refused");
		const { status, cas_revision, updated_at, ...sealedImmutable } = sealed.row;
		const { status: _s, cas_revision: _c, updated_at: _u, ...readImmutable } = read.row;
		expect(sealedImmutable).toEqual(readImmutable);
		expect([status, cas_revision]).toEqual(["sealed", 1]);
		expect(updated_at).toBeGreaterThanOrEqual(read.row.updated_at);
		expect(await transition(0, "cancelled")).toEqual({ status: "conflict" });
		expect(await transition(1, "cancelled")).toEqual({ status: "conflict" });
		await expect(transition(1, "refused")).rejects.toThrow("refusal code");
		await expect(transition(1, "applied", "EXPIRED")).rejects.toThrow("refusal code");
		expect((await transition(1, "refused", "EXPIRED")).status).toBe("updated");
	});

	test("approvals: one per (request, approver), requester excluded, open request and exact pair only", async () => {
		const request = foundationRequest("req-approval", (await dbNow()) + 60_000);
		await inSession((session) => session.insertRequest(requestRow(request)));
		expect(
			(await inSession((session) => session.insertApproval(approvalRow(request)))).status,
		).toBe("inserted");
		expect(
			await inSession((session) => session.insertApproval(approvalRow(request, CAROL, "reject"))),
		).toEqual({
			status: "duplicate",
		});
		expect(
			await inSession((session) => session.insertApproval(approvalRow(request, ALICE))),
		).toEqual({
			status: "request_mismatch",
		});
		expect(
			await inSession((session) =>
				session.insertApproval({ ...approvalRow(request, BOB), governance_rule_id: "rule-2" }),
			),
		).toEqual({ status: "request_mismatch" });
		const approvals = await inSession((session) =>
			session.readApprovals(TENANT, request.requestId),
		);
		expect(
			approvals.status === "present" && approvals.row.map((row) => [row.approver_id, row.decision]),
		).toEqual([["carol", "approve"]]);
		await inSession((session) =>
			session.transitionRequest({
				tenantId: TENANT,
				requestId: request.requestId,
				expectedRevision: 0,
				to: "sealed",
			}),
		);
		expect(await inSession((session) => session.insertApproval(approvalRow(request, BOB)))).toEqual(
			{
				status: "request_mismatch",
			},
		);
	});

	test("owner consent: owned reconstruction validates every binding; owner requests only; write-once invalidation", async () => {
		const deadline = (await dbNow()) + 60_000;
		const owner = foundationRequest("req-owner", deadline, "owner");
		const sponsor = foundationRequest("req-sponsor", deadline, "sponsor");
		await inSession(async (session) => {
			await session.insertRequest(requestRow(owner));
			await session.insertRequest(requestRow(sponsor));
		});
		expect(
			await inSession((session) =>
				session.insertOwnerConsent({ ...consentRow(owner), request_id: sponsor.requestId }),
			),
		).toEqual({ status: "request_mismatch" });
		for (const change of [
			{ ownership_revision: "or-2" },
			{ resource_incarnation: "inc-2" },
			{ owner_id: "mallory" },
			{ tenant_role_revision: "tr-2" },
			{ payload_digest: "e".repeat(64) },
		])
			expect(
				await inSession((session) =>
					session.insertOwnerConsent({ ...consentRow(owner), ...change }),
				),
			).toEqual({
				status: "request_mismatch",
			});
		expect(
			(await inSession((session) => session.insertOwnerConsent(consentRow(owner)))).status,
		).toBe("inserted");
		expect(await inSession((session) => session.insertOwnerConsent(consentRow(owner)))).toEqual({
			status: "duplicate",
		});
		const stored = await inSession((session) => session.readOwnerConsent(TENANT, owner.requestId));
		if (stored.status !== "present") throw new Error("consent missing");
		expect(Object.keys(stored.row)).toEqual([
			...GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING,
			"invalidation_reason",
		]);
		expect(stored.row.invalidation_reason).toBeNull();
		const rebuilt = reconstructGovernanceFoundationOwnerConsent(stored.row);
		if (!rebuilt.ok) throw new Error("reconstruction refused");
		// The stored creation time is the server's, so it differs from the in-process consent; every
		// other binding is identical and the reconstructed consent is valid on its own merits.
		expect({ ...rebuilt.consent, createdAt: 0 }).toEqual({
			...(owner.ownerConsent as object),
			createdAt: 0,
		} as never);
		expect(governanceFoundationConsentStanding({ ...owner, ownerConsent: rebuilt.consent })).toBe(
			"valid",
		);
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, owner.requestId, "OWNER_CONSENT_MISMATCH"),
			),
		).toMatchObject({
			status: "invalidated",
			request: { status: "refused", refusal_code: "OWNER_CONSENT_MISMATCH", cas_revision: 1 },
		});
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, owner.requestId, "EXPIRED"),
			),
		).toEqual({
			status: "already_invalidated",
			reason: "OWNER_CONSENT_MISMATCH",
		});
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, sponsor.requestId, "EXPIRED"),
			),
		).toEqual({
			status: "absent",
		});
		await expect(
			inSession((session) =>
				session.invalidateOwnerConsent(TENANT, owner.requestId, "MAYBE" as never),
			),
		).rejects.toThrow("invalidation reason");
		const after = await inSession((session) => session.readOwnerConsent(TENANT, owner.requestId));
		if (after.status !== "present") throw new Error("consent missing");
		expect<unknown>({ ...after.row, invalidation_reason: null }).toEqual(stored.row);
		expect(after.row.invalidation_reason).toBe("OWNER_CONSENT_MISMATCH");
		expect(
			await inSession((session) => session.readOwnerConsent(TENANT, sponsor.requestId)),
		).toEqual({ status: "absent" });
	});

	test("outcomes agree with the pure foundation ledger: no kind in the key, one receipt, n+1 after void", async () => {
		const request = foundationRequest("req-ledger", (await dbNow()) + 60_000);
		await inSession((session) => session.insertRequest(requestRow(request)));
		const sequence: [number, "receipt" | "void"][] = [
			[1, "void"],
			[0, "void"],
			[0, "receipt"],
			[2, "void"],
			[1, "void"],
			[2, "receipt"],
			[3, "receipt"],
			[3, "void"],
			[2, "void"],
		];
		let ledger = EMPTY_GOVERNANCE_FOUNDATION_LEDGER;
		for (const [attempt, kind] of sequence) {
			const row = outcomeRow(request, attempt, kind);
			const pure = insertGovernanceFoundationOutcome(ledger, {
				tenantId: row.tenant_id,
				executionKey: row.execution_key,
				attempt,
				kind,
				requestId: row.request_id,
				payloadDigest: row.payload_digest,
			});
			const sql = await inSession((session) => session.insertOutcome(row));
			expect<unknown[]>([attempt, kind, sql.status]).toEqual([
				attempt,
				kind,
				pure.ok ? "inserted" : pure.reason,
			]);
			if (pure.ok) ledger = pure.ledger;
		}
		expect(
			await inSession((session) =>
				session.insertOutcome({
					...outcomeRow(request, 9, "void"),
					payload_digest: "f".repeat(64),
				}),
			),
		).toEqual({ status: "request_mismatch" });
		const read = await inSession((session) =>
			session.readOutcomes(TENANT, `ek-${request.requestId}`),
		);
		expect(
			read.status === "present" && read.row.map((row) => `${row.attempt}:${row.kind}`),
		).toEqual(["0:void", "1:void", "2:receipt"]);
	});

	test("two connections: receipt and void race on the same row; the loser re-reads the winner", async () => {
		const request = foundationRequest("race-1", (await dbNow()) + 60_000);
		await inSession((session) => session.insertRequest(requestRow(request)));
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const effect = inSession(async (session) => {
			const result = await session.insertOutcome(outcomeRow(request, 0, "receipt"));
			entered();
			await held;
			return result;
		});
		await inside;
		let attempts = 0;
		let finished = false;
		const resolver = inSession(
			async (session) => {
				attempts += 1;
				return session.insertOutcome(outcomeRow(request, 0, "void"));
			},
			second,
			3,
		).finally(() => {
			finished = true;
		});
		await sleep(200);
		// The void waits on the receipt's unique-key entry; it cannot finish while the effect holds it.
		expect(finished).toBe(false);
		release();
		expect((await effect).status).toBe("inserted");
		expect(await resolver).toMatchObject({ status: "attempt_taken", winner: { kind: "receipt" } });
		// Its first attempt hit the serialization failure; the retry saw the committed receipt.
		expect(attempts).toBe(2);
	});

	test("B2: invalidation and terminal refusal are indivisible; stale or concurrent seals lose", async () => {
		const names = postgresGovernanceTableNames(PREFIX);
		const prepare = async (id: string) => {
			const request = foundationRequest(id, (await dbNow()) + 60_000, "owner");
			await inSession(async (session) => {
				await session.insertRequest(requestRow(request));
				expect((await session.insertOwnerConsent(consentRow(request))).status).toBe("inserted");
			});
			return request;
		};
		const state = async (id: string) => {
			const read = await inSession((session) => session.readRequest(TENANT, id));
			return read.status === "present"
				? [read.row.status, read.row.refusal_code, read.row.cas_revision]
				: read.status;
		};
		const hold = () => {
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered!: () => void;
			const inside = new Promise<void>((resolve) => {
				entered = resolve;
			});
			return { release, held, entered, inside };
		};

		// 1. Stale seal: read at revision 0, invalidation commits, the seal at either revision loses.
		const stale = await prepare("b2-stale");
		const seen = await inSession((session) => session.readRequest(TENANT, stale.requestId), second);
		const seenRevision = seen.status === "present" ? seen.row.cas_revision : -1;
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, stale.requestId, "PRIOR_STATE_MISMATCH"),
			),
		).toMatchObject({
			status: "invalidated",
			request: { status: "refused", refusal_code: "OWNER_CONSENT_MISMATCH", cas_revision: 1 },
		});
		for (const expectedRevision of [seenRevision, seenRevision + 1])
			expect(
				await inSession(
					(session) =>
						session.transitionRequest({
							tenantId: TENANT,
							requestId: stale.requestId,
							expectedRevision,
							to: "sealed",
						}),
					second,
				),
			).toEqual({ status: "conflict" });
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, stale.requestId, "EXPIRED"),
			),
		).toEqual({ status: "already_invalidated", reason: "PRIOR_STATE_MISMATCH" });
		const stored = await inSession((session) => session.readOwnerConsent(TENANT, stale.requestId));
		if (stored.status !== "present") throw new Error("consent missing");
		expect(stored.row.invalidation_reason).toBe("PRIOR_STATE_MISMATCH");
		const rebuilt = reconstructGovernanceFoundationOwnerConsent(stored.row);
		expect(
			rebuilt.ok &&
				governanceFoundationConsentStanding({ ...stale, ownerConsent: rebuilt.consent }),
		).toBe("mismatch");
		expect(
			await inSession((session) => session.insertOutcome(outcomeRow(stale, 0, "receipt"))),
		).toEqual({ status: "consent_invalidated" });

		// 2. Seal holds the request row; a concurrent invalidation blocks, then fails to serialize;
		// its retry refuses the SEALED request, and no receipt or `applied` can follow.
		const sealedFirst = await prepare("b2-sealed");
		const s = hold();
		const seal = inSession(async (session) => {
			const result = await session.transitionRequest({
				tenantId: TENANT,
				requestId: sealedFirst.requestId,
				expectedRevision: 0,
				to: "sealed",
			});
			s.entered();
			await s.held;
			return result;
		});
		await s.inside;
		const blockedInvalidation = inSession(
			(session) =>
				session.invalidateOwnerConsent(TENANT, sealedFirst.requestId, "OWNER_CONSENT_MISMATCH"),
			second,
			1,
		).then(
			(value) => value,
			(error: unknown) => error,
		);
		await sleep(200);
		s.release();
		expect((await seal).status).toBe("updated");
		expect(isRetryableSerializationError(await blockedInvalidation)).toBe(true);
		expect(
			await inSession(
				(session) =>
					session.invalidateOwnerConsent(TENANT, sealedFirst.requestId, "OWNER_CONSENT_MISMATCH"),
				second,
			),
		).toMatchObject({ status: "invalidated", request: { status: "refused", cas_revision: 2 } });
		expect(
			await inSession((session) => session.insertOutcome(outcomeRow(sealedFirst, 0, "receipt"))),
		).toEqual({ status: "consent_invalidated" });
		expect(
			await inSession((session) =>
				session.transitionRequest({
					tenantId: TENANT,
					requestId: sealedFirst.requestId,
					expectedRevision: 2,
					to: "applied",
				}),
			),
		).toEqual({ status: "conflict" });

		// 3. Invalidation holds the rows; a concurrent seal blocks, then fails to serialize; its
		// retry observes the refused request and writes nothing.
		const invalidFirst = await prepare("b2-invalid-first");
		const i = hold();
		const invalidation = inSession(async (session) => {
			const result = await session.invalidateOwnerConsent(
				TENANT,
				invalidFirst.requestId,
				"OWNER_CONSENT_MISMATCH",
			);
			i.entered();
			await i.held;
			return result;
		});
		await i.inside;
		const blockedSeal = inSession(
			(session) =>
				session.transitionRequest({
					tenantId: TENANT,
					requestId: invalidFirst.requestId,
					expectedRevision: 0,
					to: "sealed",
				}),
			second,
			1,
		).then(
			(value) => value,
			(error: unknown) => error,
		);
		await sleep(200);
		i.release();
		expect((await invalidation).status).toBe("invalidated");
		expect(isRetryableSerializationError(await blockedSeal)).toBe(true);
		expect(
			await inSession(
				(session) =>
					session.transitionRequest({
						tenantId: TENANT,
						requestId: invalidFirst.requestId,
						expectedRevision: 0,
						to: "sealed",
					}),
				second,
			),
		).toEqual({ status: "conflict" });
		expect(await state(invalidFirst.requestId)).toEqual(["refused", "OWNER_CONSENT_MISMATCH", 1]);

		// 4. Defence in depth: a marker written outside the store (request left open) still blocks
		// `sealed`, a receipt, and keeps its reason; a void is still allowed.
		const raw = await prepare("b2-raw");
		await executor.query(
			`UPDATE ${schema}.${names.consent} SET invalidation_reason = 'EXPIRED' WHERE request_id = $1`,
			[raw.requestId],
		);
		expect(await state(raw.requestId)).toEqual(["open", null, 0]);
		expect(
			await inSession((session) =>
				session.transitionRequest({
					tenantId: TENANT,
					requestId: raw.requestId,
					expectedRevision: 0,
					to: "sealed",
				}),
			),
		).toEqual({ status: "conflict" });
		expect(
			await inSession((session) => session.insertOutcome(outcomeRow(raw, 0, "receipt"))),
		).toEqual({ status: "consent_invalidated" });
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, raw.requestId, "OWNER_CONSENT_MISMATCH"),
			),
		).toEqual({ status: "already_invalidated", reason: "EXPIRED" });
		expect(
			(await inSession((session) => session.insertOutcome(outcomeRow(raw, 0, "void")))).status,
		).toBe("inserted");

		// 5. A terminal request is not invalidated after the fact; recovery needs a new request.
		const cancelled = await prepare("b2-cancel");
		await inSession((session) =>
			session.transitionRequest({
				tenantId: TENANT,
				requestId: cancelled.requestId,
				expectedRevision: 0,
				to: "cancelled",
			}),
		);
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, cancelled.requestId, "EXPIRED"),
			),
		).toEqual({ status: "request_terminal", state: "cancelled" });
		const replacement = await prepare("b2-stale-retry");
		expect(
			(
				await inSession((session) =>
					session.transitionRequest({
						tenantId: TENANT,
						requestId: replacement.requestId,
						expectedRevision: 0,
						to: "sealed",
					}),
				)
			).status,
		).toBe("updated");
		expect(await state(stale.requestId)).toEqual(["refused", "OWNER_CONSENT_MISMATCH", 1]);
	});

	test("two connections: a stale cancel loses to a committed seal under the request lock", async () => {
		const request = foundationRequest("cas-1", (await dbNow()) + 60_000);
		await inSession((session) => session.insertRequest(requestRow(request)));
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const seal = inSession(async (session) => {
			const locked = await session.lockRequest(TENANT, request.requestId);
			const revision = locked.status === "present" ? locked.row.cas_revision : -1;
			const result = await session.transitionRequest({
				tenantId: TENANT,
				requestId: request.requestId,
				expectedRevision: revision,
				to: "sealed",
			});
			entered();
			await held;
			return result;
		});
		await inside;
		// One attempt only: the blocked lock surfaces the serialization failure itself.
		const cancel = inSession(
			async (session) => {
				const locked = await session.lockRequest(TENANT, request.requestId);
				const revision = locked.status === "present" ? locked.row.cas_revision : -1;
				return session.transitionRequest({
					tenantId: TENANT,
					requestId: request.requestId,
					expectedRevision: revision,
					to: "cancelled",
				});
			},
			second,
			1,
		).then(
			(value) => value,
			(error: unknown) => error,
		);
		await sleep(200);
		release();
		expect((await seal).status).toBe("updated");
		expect(isRetryableSerializationError(await cancel)).toBe(true);
		// A retried cancel observes the sealed state and the bumped revision: it writes nothing.
		expect(
			await inSession(async (session) => {
				const locked = await session.lockRequest(TENANT, request.requestId);
				const revision = locked.status === "present" ? locked.row.cas_revision : -1;
				expect(revision).toBe(1);
				return session.transitionRequest({
					tenantId: TENANT,
					requestId: request.requestId,
					expectedRevision: 0,
					to: "cancelled",
				});
			}, second),
		).toEqual({ status: "conflict" });
	});

	test("expiry resolver: fresh transaction, clock_timestamp deadline, void-if-absent, never a receipt", async () => {
		const start = await dbNow();
		const request = foundationRequest("req-expiry", start + 1_500);
		const cancelled = foundationRequest("req-expiry-cancel", start + 1_500);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(request));
			await session.transitionRequest({
				tenantId: TENANT,
				requestId: request.requestId,
				expectedRevision: 0,
				to: "sealed",
			});
			await session.insertRequest(requestRow(cancelled));
			await session.transitionRequest({
				tenantId: TENANT,
				requestId: cancelled.requestId,
				expectedRevision: 0,
				to: "cancelled",
			});
		});
		const resolve = (gate = admitted, requestId = request.requestId) =>
			resolvePostgresGovernanceExpiry(executor, { ...options, gate, tenantId: TENANT, requestId });
		expect(await resolve()).toEqual({ status: "not_expired" });
		await sleep(Math.max(0, start + 1_700 - (await dbNow())));
		expect(await resolve()).toMatchObject({
			status: "void",
			wrote: true,
			outcome: { attempt: 0, kind: "void" },
		});
		const read = await inSession((session) => session.readRequest(TENANT, request.requestId));
		expect(read.status === "present" && read.row.status).toBe("void");
		expect(await resolve()).toMatchObject({ status: "void", wrote: false });
		expect(
			await inSession((session) => session.insertOutcome(outcomeRow(request, 0, "receipt"))),
		).toMatchObject({
			status: "attempt_taken",
			winner: { kind: "void" },
		});
		expect(await resolve(admitted, cancelled.requestId)).toEqual({
			status: "terminal_without_outcome",
			state: "cancelled",
		});
		expect(await resolve(admitted, "missing")).toEqual({ status: "absent" });
	});

	test("R1: a governed column moved to any other collation is refused; the reference admits", async () => {
		const names = postgresGovernanceTableNames(PREFIX);
		const fresh = async (suffix: string) => {
			const s = `${schema}_c${suffix}`;
			extraSchemas.push(s);
			await executor.query(`CREATE SCHEMA ${s}`);
			for (const statement of createPostgresGovernanceMigrations({
				schema: s,
				tablePrefix: PREFIX,
			}))
				await executor.query(statement);
			return s;
		};
		const refuses = async (s: string, label: string) => {
			await expect(
				withSerializableRetry(executor, (tx) =>
					assertPostgresGovernanceSchema(tx, { schema: s, tablePrefix: PREFIX }),
				),
				label,
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			await expect(
				withSerializableRetry(executor, (tx) =>
					applyPostgresGovernanceMigrations(tx, { schema: s, tablePrefix: PREFIX }),
				),
				label,
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
			await expect(
				withSerializableRetry(executor, async (tx) =>
					openPostgresGovernanceStoreSession(tx, { schema: s, tablePrefix: PREFIX }),
				),
				label,
			).rejects.toBeInstanceOf(PostgresGovernanceSchemaError);
		};
		// The untouched reference schema admits.
		const clean = await fresh("clean");
		await withSerializableRetry(executor, (tx) =>
			assertPostgresGovernanceSchema(tx, { schema: clean, tablePrefix: PREFIX }),
		);
		// Deterministic collations that always exist and differ from the column default.
		let index = 0;
		for (const collation of ['"C"', '"POSIX"'])
			for (const [table, column] of [
				[names.outcome, "execution_key"],
				[names.request, "execution_key"],
				[names.approval, "approver_id"],
				[names.request, "resource_incarnation"],
			] as const) {
				const s = await fresh(`d${index++}`);
				await executor.query(
					`ALTER TABLE ${s}.${table} ALTER COLUMN ${column} TYPE text COLLATE ${collation}`,
				);
				await refuses(s, `${table}.${column} COLLATE ${collation}`);
			}
		// A non-deterministic collation, when the server has ICU.
		const s = await fresh("icu");
		let icu = true;
		try {
			await executor.query(
				`CREATE COLLATION ${s}.governance_ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
			);
		} catch (error) {
			icu = false;
			console.warn(`! non-deterministic collation case not exercised: ${String(error)}`);
		}
		if (icu) {
			await executor.query(
				`ALTER TABLE ${s}.${names.outcome} ALTER COLUMN execution_key TYPE text COLLATE ${s}.governance_ci`,
			);
			await refuses(s, "non-deterministic execution_key");
		}
	});

	test("R2: a durable void or receipt replays before any clock decision; an earlier clock changes nothing", async () => {
		const names = postgresGovernanceTableNames(PREFIX);
		// The real server clock cannot run backwards, so the "earlier" resolver reading is simulated
		// by rewriting only the clock_timestamp() result row; every other statement is forwarded.
		const atClock = (now: number) =>
			createPgExecutor(
				interceptingPool(pool, (sql, rows) =>
					sql.includes("::bigint::text AS now_ms") ? [{ now_ms: String(now) }] : rows,
				),
			);
		const resolveWith = (
			target: ParameterizedSqlExecutor,
			requestId: string,
			gate: PostgresGovernanceAdmissionGate = admitted,
		) => resolvePostgresGovernanceExpiry(target, { ...options, gate, tenantId: TENANT, requestId });
		const snapshot = async (request: GovernanceFoundationRequest) => {
			const read = await inSession((session) => session.readRequest(TENANT, request.requestId));
			const outcomes = await executor.query<{ attempt: number; kind: string }>(
				`SELECT attempt, kind FROM ${schema}.${names.outcome} WHERE request_id = $1 ORDER BY attempt`,
				[request.requestId],
			);
			return [
				read.status === "present" ? [read.row.status, read.row.cas_revision] : read.status,
				outcomes.rows.map((row) => `${row.attempt}:${row.kind}`),
			];
		};
		const start = await dbNow();
		const deadline = start + 60_000;
		const voided = foundationRequest("r2-void", deadline);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(voided));
			await session.transitionRequest({
				tenantId: TENANT,
				requestId: voided.requestId,
				expectedRevision: 0,
				to: "sealed",
			});
		});
		// Expire it with a clock after the deadline: the durable void is written once.
		expect(await resolveWith(atClock(deadline + 1), voided.requestId)).toMatchObject({
			status: "void",
			wrote: true,
		});
		const afterVoid = await snapshot(voided);
		expect(afterVoid).toEqual([["void", 2], ["0:void"]]);
		// Later resolvers reading an EARLIER clock (and the real, earlier server clock) still replay it.
		for (const target of [atClock(deadline - 1), atClock(start), executor])
			expect(await resolveWith(target, voided.requestId)).toMatchObject({
				status: "void",
				wrote: false,
				outcome: { attempt: 0, kind: "void" },
			});
		expect(await snapshot(voided)).toEqual(afterVoid);
		expect(
			await resolveWith(atClock(deadline - 1), voided.requestId, { admit: async () => "pending" }),
		).toEqual({ status: "restore_admission_pending" });
		// Receipt control.
		const applied = foundationRequest("r2-receipt", deadline);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(applied));
			await session.insertOutcome(outcomeRow(applied, 0, "receipt"));
		});
		expect(await resolveWith(atClock(deadline - 1), applied.requestId)).toMatchObject({
			status: "receipt",
			outcome: { kind: "receipt" },
		});
		// A void request missing its durable void row: never "not expired", never a new claim.
		const broken = foundationRequest("r2-broken", deadline);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(broken));
			await session.transitionRequest({
				tenantId: TENANT,
				requestId: broken.requestId,
				expectedRevision: 0,
				to: "void",
			});
		});
		const before = await snapshot(broken);
		expect(before).toEqual([["void", 1], []]);
		for (const target of [atClock(deadline - 1), atClock(deadline + 1)])
			expect(await resolveWith(target, broken.requestId)).toEqual({ status: "unreadable" });
		expect(await snapshot(broken)).toEqual(before);
	});

	test("attempt order: outcomes order numerically across 9/10/11; latest durable void replays, no implicit n+1", async () => {
		const deadline = (await dbNow()) + 60_000;
		const chain = async (
			request: GovernanceFoundationRequest,
			voids: number,
			receiptAt?: number,
		) => {
			await inSession(async (session) => {
				await session.insertRequest(requestRow(request));
				await session.transitionRequest({
					tenantId: TENANT,
					requestId: request.requestId,
					expectedRevision: 0,
					to: "sealed",
				});
				// Each successor is admitted only after its predecessor's durable void.
				for (let attempt = 0; attempt < voids; attempt += 1)
					expect((await session.insertOutcome(outcomeRow(request, attempt, "void"))).status).toBe(
						"inserted",
					);
				if (receiptAt !== undefined)
					expect(
						(await session.insertOutcome(outcomeRow(request, receiptAt, "receipt"))).status,
					).toBe("inserted");
			});
		};
		const state = async (request: GovernanceFoundationRequest) => {
			const read = await inSession((session) => session.readRequest(TENANT, request.requestId));
			const outcomes = await inSession((session) =>
				session.readOutcomes(TENANT, `ek-${request.requestId}`),
			);
			return [
				read.status === "present" ? [read.row.status, read.row.cas_revision] : read.status,
				outcomes.status === "present"
					? outcomes.row.map((row) => `${row.attempt}:${row.kind}`)
					: outcomes.status,
			];
		};
		const resolve = (requestId: string) =>
			resolvePostgresGovernanceExpiry(executor, {
				...options,
				gate: admitted,
				tenantId: TENANT,
				requestId,
			});

		// Durable voids 0..11: numeric ascending, latest (11) replayed before the deadline.
		const voids = foundationRequest("ao-voids", deadline);
		await chain(voids, 12);
		const expected: unknown[] = [
			["sealed", 1],
			Array.from({ length: 12 }, (_, attempt) => `${attempt}:void`),
		];
		expect<unknown>(await state(voids)).toEqual(expected);
		expect(await resolve(voids.requestId)).toEqual({
			status: "void",
			wrote: false,
			outcome: outcomeRow(voids, 11, "void"),
		});
		// Nothing written: no attempt 12, request untouched.
		expect<unknown>(await state(voids)).toEqual(expected);
		// The loser re-read uses the same numeric order: a duplicate at 11 reports 11.
		expect(
			await inSession((session) => session.insertOutcome(outcomeRow(voids, 11, "receipt"))),
		).toEqual({ status: "attempt_taken", winner: outcomeRow(voids, 11, "void") });

		// Receipt control at the 9/10 boundary: voids 0..9 and a receipt at 10.
		const receipt = foundationRequest("ao-receipt", deadline);
		await chain(receipt, 10, 10);
		expect(await resolve(receipt.requestId)).toEqual({
			status: "receipt",
			outcome: outcomeRow(receipt, 10, "receipt"),
		});
		expect((await state(receipt))[1]).toEqual([
			...Array.from({ length: 10 }, (_, attempt) => `${attempt}:void`),
			"10:receipt",
		]);
	});

	test("restore admission precedes every outcome lookup, including a committed receipt replay", async () => {
		const request = foundationRequest("req-restore", (await dbNow()) + 60_000);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(request));
			await session.insertOutcome(outcomeRow(request, 0, "receipt"));
		});
		const pending: PostgresGovernanceAdmissionGate[] = [
			{ admit: async () => "pending" },
			{ admit: async () => ({ epoch: "epoch-restored" }) },
			{
				admit: async () => {
					throw new Error("gate down");
				},
			},
			{ admit: async () => ({ epoch: "" }) },
		];
		for (const gate of pending)
			expect(
				await resolvePostgresGovernanceExpiry(executor, {
					...options,
					gate,
					tenantId: TENANT,
					requestId: request.requestId,
				}),
			).toEqual({ status: "restore_admission_pending" });
		let reads = 0;
		await inSession(async (session) => {
			for (const gate of pending)
				expect(
					await admitPostgresGovernanceRequest(
						gate,
						session,
						TENANT,
						request.requestId,
						async () => {
							reads += 1;
						},
					),
				).toEqual({ status: "restore_admission_pending" });
		});
		expect(reads).toBe(0);
		expect(
			await resolvePostgresGovernanceExpiry(executor, {
				...options,
				gate: admitted,
				tenantId: TENANT,
				requestId: request.requestId,
			}),
		).toMatchObject({ status: "receipt", outcome: { kind: "receipt" } });
	});

	test("a session requires a registered SERIALIZABLE transaction", async () => {
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, async (tx) =>
				openPostgresGovernanceStoreSession(tx, options),
			),
		).rejects.toThrow();
	});

	test("clock: a nonowner first decision cannot precede creation and can recover", async () => {
		let mode: "create" | "early" | "recover" = "create";
		const clocked = createPgExecutor(
			interceptingPool(pool, (sql, rows) =>
				sql.includes("::bigint::text AS now_ms")
					? [{ now_ms: mode === "early" ? "1999" : "2000" }]
					: rows,
			),
		);
		const request = foundationRequest("req-clock-floor", 2_100);
		await inSession((session) => session.insertRequest(requestRow(request)), clocked, 1);
		mode = "early";
		await expect(
			inSession((session) => session.insertApproval(approvalRow(request)), clocked, 1),
		).rejects.toBeInstanceOf(PostgresGovernanceClockUnavailableError);
		expect(await inSession((session) => session.readApprovals(TENANT, request.requestId))).toEqual({
			status: "present",
			row: [],
		});
		mode = "recover";
		expect(
			(await inSession((session) => session.insertApproval(approvalRow(request)), clocked, 1))
				.status,
		).toBe("inserted");
	});

	test("clock: a regressing clock_timestamp reading is unavailable and rolls back (simulated)", async () => {
		const readings = ["5000000000000", "4000000000000"];
		const regressing = createPgExecutor(
			interceptingPool(pool, (sql, rows) =>
				sql.includes("clock_timestamp()) * 1000)::bigint::text AS now_ms") && readings.length
					? [{ now_ms: readings.shift() }]
					: rows,
			),
		);
		const request = foundationRequest("req-clock", 5_000_000_000_100);
		await expect(
			inSession((session) => session.insertRequest(requestRow(request)), regressing, 1),
		).rejects.toBeInstanceOf(PostgresGovernanceClockUnavailableError);
		expect(await inSession((session) => session.readRequest(TENANT, request.requestId))).toEqual({
			status: "absent",
		});
		const broken = createPgExecutor(
			interceptingPool(pool, (sql, rows) =>
				sql.includes("::bigint::text AS now_ms") ? [{ now_ms: "not a number" }] : rows,
			),
		);
		await expect(inSession(async () => undefined, broken, 1)).rejects.toBeInstanceOf(
			PostgresGovernanceClockUnavailableError,
		);
	});

	test("corrupt reads are reported as unreadable data, never repaired (simulated)", async () => {
		const request = foundationRequest("req-corrupt", (await dbNow()) + 60_000);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(request));
			await session.insertApproval(approvalRow(request));
			await session.insertOutcome(outcomeRow(request, 0, "void"));
		});
		const owner = foundationRequest("req-corrupt-owner", (await dbNow()) + 60_000, "owner");
		await inSession(async (session) => {
			await session.insertRequest(requestRow(owner));
			await session.insertOwnerConsent(consentRow(owner));
		});
		const corrupt = createPgExecutor(
			interceptingPool(pool, (sql, rows) =>
				/^SELECT tenant_id, (request_id|execution_key)/.test(sql) && !sql.includes("pg_catalog")
					? rows.map((row) => ({ ...row, tenant_id: "" }))
					: rows,
			),
		);
		await inSession(async (session) => {
			expect(await session.readRequest(TENANT, request.requestId)).toEqual({
				status: "unreadable",
			});
			expect(await session.readApprovals(TENANT, request.requestId)).toEqual({
				status: "unreadable",
			});
			expect(await session.readOutcomes(TENANT, `ek-${request.requestId}`)).toEqual({
				status: "unreadable",
			});
			expect(await session.readOwnerConsent(TENANT, owner.requestId)).toEqual({
				status: "unreadable",
			});
		}, corrupt);
	});
});
