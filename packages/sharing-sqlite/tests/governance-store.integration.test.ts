/**
 * PROVISIONAL ROLEBOOK-74 governance SQL-store FOUNDATION tests on real SQLite files. The rows are
 * produced and judged by the actual pure foundation (`packages/sharing/src/governance-foundation-*`);
 * nothing is mocked. These prove storage constraints and races only, not authorization: no
 * Sharing effect, hierarchy, identity projection or Core evaluation is involved.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
	canonicalGovernanceFoundationJson,
	governanceFoundationPayloadDigest,
} from "../../sharing/src/governance-foundation-capture.js";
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
import type {
	GovernanceFoundationOutcome,
	GovernanceFoundationRequest,
} from "../../sharing/src/governance-foundation-types.js";
import {
	createBunSqliteQueryExecutorWithHost,
	isBunSqliteQueryExecutor,
} from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applySqliteGovernanceMigrations,
	assertSqliteGovernanceSchema,
	createSqliteGovernanceMigrations,
	SqliteGovernanceSchemaError,
	sqliteGovernanceTableNames,
} from "../src/governance-migrations.js";
import {
	admitSqliteGovernanceRequest,
	openSqliteGovernanceStoreSession,
	resolveSqliteGovernanceExpiry,
	SqliteGovernanceClockUnavailableError,
	type SqliteGovernanceAdmissionGate,
	type SqliteGovernanceOutcomeRow,
	type SqliteGovernanceStoreSession,
} from "../src/governance-store.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import {
	isRetryableBusyError,
	withImmediateRetry,
	type ParameterizedSqliteExecutor,
	type SqlValue,
} from "../src/sql.js";
import { portWorkerHost } from "./bun-query-support.js";

const TENANT = "t1";
const EPOCH = "epoch-1";
const DEADLINE = 10_000;
const PAIR = {
	policyRevision: "p7",
	tenantRoleRevision: "tr-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "g3",
};
const OWEN = { type: "user", id: "owen" };
const BOB = { type: "user", id: "bob" };
const ALICE = { type: "user", id: "alice" };

function transferPayload() {
	return {
		version: "rolebook.governance.request/1",
		command: "transferOwnership",
		tenantId: TENANT,
		resource: { type: "project", id: "p1", incarnation: "inc-1" },
		target: { ...BOB },
		formerOwner: { mode: "role", role: "editor" },
		prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
	};
}

function grantPayload() {
	return {
		version: "rolebook.governance.request/1",
		command: "grantRole",
		tenantId: TENANT,
		resource: { type: "project", id: "p1", incarnation: "inc-1" },
		target: { ...BOB },
		role: "editor",
		expiresAt: null,
		prior: { kind: "absent" },
	};
}

function foundationRequest(
	requestId: string,
	kind: "owner" | "sponsor" | "grant" = "grant",
): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId,
		executionKey: `ek-${requestId}`,
		requester: kind === "owner" ? OWEN : ALICE,
		payload: kind === "grant" ? grantPayload() : transferPayload(),
		policyRolePair: PAIR,
		threshold: 1,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
		...(kind === "owner"
			? {
					ownerAuthorization: {
						now: readGovernanceFoundationClock(() => 500),
						eligibility: "eligible",
						guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
					},
				}
			: {}),
	});
	if (!result.ok) throw new Error("fixture request refused");
	return result.request;
}

/** The persisted request row for a foundation request, column names as in the schema spec. */
function requestRow(request: GovernanceFoundationRequest) {
	const execution = request.execution;
	if (!execution) throw new Error("fixture");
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
		policy_revision: request.policyRolePair.policyRevision,
		tenant_role_revision: request.policyRolePair.tenantRoleRevision,
		governance_rule_id: request.policyRolePair.governanceRuleId,
		governance_rule_revision: request.policyRolePair.governanceRuleRevision,
		threshold: request.threshold,
		deadline: request.deadline,
		restore_epoch: request.restoreEpoch,
		execution_key: execution.executionKey,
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
		policy_revision: consent.policyRolePair.policyRevision,
		tenant_role_revision: consent.policyRolePair.tenantRoleRevision,
		governance_rule_id: consent.policyRolePair.governanceRuleId,
		governance_rule_revision: consent.policyRolePair.governanceRuleRevision,
	};
}

function approvalRow(
	request: GovernanceFoundationRequest,
	approver = { type: "user", id: "carol" },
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
): SqliteGovernanceOutcomeRow {
	return {
		tenant_id: request.tenantId,
		execution_key: request.execution?.executionKey ?? "",
		attempt,
		kind,
		request_id: request.requestId,
		payload_digest: request.payloadDigest,
	};
}

const admitted: SqliteGovernanceAdmissionGate = { admit: async () => ({ epoch: EPOCH }) };

const DRIVERS = ["bun", "libsql", "worker"] as const;

describe.each(DRIVERS)("governance SQL store on SQLite %s", (driver) => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-"));
	const path = join(directory, "governance.sqlite");
	// The test's own connection for direct edits; the executor opens its own.
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
	const bun = driver === "bun" ? createBunSqliteExecutor(path) : undefined;
	const libsql =
		driver === "bun" || driver === "worker"
			? undefined
			: createLibsqlExecutor(() => createClient({ url: `file:${path}` }));
	const executor: ParameterizedSqliteExecutor =
		bun ??
		libsql ??
		createBunSqliteQueryExecutorWithHost({ filename: path, maxConnections: 1 }, portWorkerHost());
	const tablePrefix = "g";
	let clockValue = 1_000;
	const clock = () => clockValue;
	const inSession = <T>(work: (session: SqliteGovernanceStoreSession) => Promise<T>) =>
		withImmediateRetry(executor, async (tx) =>
			work(await openSqliteGovernanceStoreSession(tx, { tablePrefix, clock })),
		);

	beforeAll(async () => {
		await applySqliteGovernanceMigrations(executor, { tablePrefix });
	});
	afterAll(async () => {
		if (isBunSqliteQueryExecutor(executor)) await executor.close();
		await bun?.close();
		await libsql?.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});

	test("migration is idempotent and its tables mirror the foundation schema exactly", async () => {
		await applySqliteGovernanceMigrations(executor, { tablePrefix });
		const names = sqliteGovernanceTableNames(tablePrefix);
		const tables = {
			governance_request: names.request,
			governance_approval: names.approval,
			governance_owner_consent: names.consent,
			governance_outcome: names.outcome,
		} as const;
		for (const [spec, table] of Object.entries(tables) as [keyof typeof tables, string][]) {
			const info = (
				await executor.query<{ name: string; pk: number }>(
					`SELECT name, pk FROM pragma_table_info(?)`,
					[table],
				)
			).rows;
			expect(info.map((column) => column.name)).toEqual([
				...GOVERNANCE_FOUNDATION_SCHEMA[spec].columns,
			]);
			expect(
				info
					.filter((column) => column.pk > 0)
					.sort((left, right) => left.pk - right.pk)
					.map((column) => column.name),
			).toEqual([...GOVERNANCE_FOUNDATION_SCHEMA[spec].primaryKey]);
		}
		const indexes = (
			await executor.query<{ name: string; unique: number; partial: number }>(
				`SELECT name, "unique", partial FROM pragma_index_list(?)`,
				[names.outcome],
			)
		).rows;
		const receipt = indexes.find((index) => index.name === names.outcomeOneReceipt);
		expect(receipt).toMatchObject({ unique: 1, partial: 1 });
		const receiptColumns = (
			await executor.query<{ name: string }>(`SELECT name FROM pragma_index_info(?)`, [
				names.outcomeOneReceipt,
			])
		).rows.map((row) => row.name);
		expect(receiptColumns).toEqual(["tenant_id", "execution_key"]);
		const requestKey = (
			await executor.query<{ name: string }>(`SELECT name FROM pragma_index_info(?)`, [
				names.requestExecutionKey,
			])
		).rows.map((row) => row.name);
		expect(requestKey).toEqual(["tenant_id", "execution_key"]);
		// No recipient-acceptance relation or column exists anywhere in the governance schema.
		const all = (
			await executor.query<{ sql: string | null }>(
				`SELECT sql FROM main.sqlite_schema WHERE name LIKE 'g_governance%'`,
			)
		).rows;
		expect(all.some((row) => /accept|recipient/i.test(row.sql ?? ""))).toBe(false);
	});

	test("request rows are immutable: re-insert conflicts and CAS touches only status columns", async () => {
		const request = foundationRequest(`req-immutable-${driver}`);
		const first = await inSession((session) => session.insertRequest(requestRow(request)));
		expect(first.status).toBe("inserted");
		const again = await inSession((session) =>
			session.insertRequest({
				...requestRow(request),
				threshold: 0,
				resource_incarnation: "inc-9",
			}),
		);
		expect(again).toEqual({ status: "conflict" });
		const read = await inSession((session) => session.readRequest(TENANT, request.requestId));
		if (read.status !== "present") throw new Error("missing");
		expect(read.row.threshold).toBe(1);
		expect(read.row.resource_incarnation).toBe("inc-1");
		expect(read.row.payload_json).toBe(canonicalGovernanceFoundationJson(request.payload));
		expect(governanceFoundationPayloadDigest(request.payload)).toBe(read.row.payload_digest);
		const sealed = await inSession((session) =>
			session.transitionRequest({
				tenantId: TENANT,
				requestId: request.requestId,
				expectedRevision: 0,
				to: "sealed",
			}),
		);
		if (sealed.status !== "updated") throw new Error("seal refused");
		const { status, cas_revision, updated_at, ...sealedImmutable } = sealed.row;
		const { status: _s, cas_revision: _c, updated_at: _u, ...readImmutable } = read.row;
		expect(sealedImmutable).toEqual(readImmutable);
		expect([status, cas_revision]).toEqual(["sealed", 1]);
		expect(updated_at).toBeGreaterThanOrEqual(read.row.updated_at);
	});

	test("CAS: a stale revision, a terminal state or an illegal transition writes nothing", async () => {
		const request = foundationRequest(`req-cas-${driver}`);
		await inSession((session) => session.insertRequest(requestRow(request)));
		const transition = (
			expectedRevision: number,
			to: Parameters<SqliteGovernanceStoreSession["transitionRequest"]>[0]["to"],
			refusalCode?: "POLICY_INCOMPATIBLE",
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
		expect((await transition(0, "applied")).status).toBe("conflict");
		expect((await transition(0, "open")).status).toBe("conflict");
		expect((await transition(0, "cancelled")).status).toBe("updated");
		expect((await transition(0, "sealed")).status).toBe("conflict");
		expect((await transition(1, "sealed")).status).toBe("conflict");
		await expect(transition(1, "refused")).rejects.toThrow("refusal code");
		await expect(transition(1, "sealed", "POLICY_INCOMPATIBLE")).rejects.toThrow("refusal code");
		const refusedRequest = foundationRequest(`req-refuse-${driver}`);
		await inSession((session) => session.insertRequest(requestRow(refusedRequest)));
		const refused = await inSession((session) =>
			session.transitionRequest({
				tenantId: TENANT,
				requestId: refusedRequest.requestId,
				expectedRevision: 0,
				to: "refused",
				refusalCode: "POLICY_INCOMPATIBLE",
			}),
		);
		expect(refused.status === "updated" && refused.row.refusal_code).toBe("POLICY_INCOMPATIBLE");
	});

	test("approvals: one per (request, approver), requester excluded, open request and exact pair only", async () => {
		const request = foundationRequest(`req-approval-${driver}`);
		await inSession((session) => session.insertRequest(requestRow(request)));
		const first = await inSession((session) => session.insertApproval(approvalRow(request)));
		expect(first.status).toBe("inserted");
		expect(
			await inSession((session) =>
				session.insertApproval(approvalRow(request, { type: "user", id: "carol" }, "reject")),
			),
		).toEqual({ status: "duplicate" });
		expect(
			await inSession((session) => session.insertApproval(approvalRow(request, ALICE))),
		).toEqual({
			status: "request_mismatch",
		});
		expect(
			await inSession((session) =>
				session.insertApproval({
					...approvalRow(request, { type: "user", id: "dave" }),
					tenant_role_revision: "tr-2",
				}),
			),
		).toEqual({ status: "request_mismatch" });
		expect(
			await inSession((session) =>
				session.insertApproval({
					...approvalRow(request, { type: "user", id: "dave" }),
					payload_digest: "d".repeat(64),
				}),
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
		expect(
			await inSession((session) =>
				session.insertApproval(approvalRow(request, { type: "user", id: "dave" })),
			),
		).toEqual({ status: "request_mismatch" });
	});

	test("owner consent: owned reconstruction validates every binding; written only for owner requests", async () => {
		const owner = foundationRequest(`req-owner-${driver}`, "owner");
		const sponsor = foundationRequest(`req-sponsor-${driver}`, "sponsor");
		await inSession(async (session) => {
			await session.insertRequest(requestRow(owner));
			await session.insertRequest(requestRow(sponsor));
		});
		// A sponsor-mode request, or any wrong binding, can never get a consent row.
		expect(
			await inSession((session) =>
				session.insertOwnerConsent({ ...consentRow(owner), request_id: sponsor.requestId }),
			),
		).toEqual({ status: "request_mismatch" });
		for (const change of [
			{ ownership_revision: "or-2" },
			{ resource_incarnation: "inc-2" },
			{ owner_id: "mallory" },
			{ governance_rule_id: "rule-2" },
			{ payload_digest: "e".repeat(64) },
		])
			expect(
				await inSession((session) =>
					session.insertOwnerConsent({ ...consentRow(owner), ...change }),
				),
			).toEqual({ status: "request_mismatch" });
		clockValue = 500;
		const inserted = await inSession((session) => session.insertOwnerConsent(consentRow(owner)));
		clockValue = 1_000;
		expect(inserted.status).toBe("inserted");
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
		expect(rebuilt.consent).toEqual(owner.ownerConsent as never);
		expect(governanceFoundationConsentStanding({ ...owner, ownerConsent: rebuilt.consent })).toBe(
			"valid",
		);
		// Invalidation records a verdict once, refuses the request in the same transaction, and
		// never rewrites a binding.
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
				session.transitionRequest({
					tenantId: TENANT,
					requestId: owner.requestId,
					expectedRevision: 1,
					to: "sealed",
				}),
			),
		).toEqual({ status: "conflict" });
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, owner.requestId, "EXPIRED"),
			),
		).toEqual({ status: "already_invalidated", reason: "OWNER_CONSENT_MISMATCH" });
		expect(
			await inSession((session) =>
				session.invalidateOwnerConsent(TENANT, sponsor.requestId, "EXPIRED"),
			),
		).toEqual({ status: "absent" });
		const after = await inSession((session) => session.readOwnerConsent(TENANT, owner.requestId));
		if (after.status !== "present") throw new Error("consent missing");
		expect<unknown>({ ...after.row, invalidation_reason: null }).toEqual(stored.row);
		expect(after.row.invalidation_reason).toBe("OWNER_CONSENT_MISMATCH");
		const reloaded = reconstructGovernanceFoundationOwnerConsent(after.row);
		expect(
			reloaded.ok &&
				governanceFoundationConsentStanding({ ...owner, ownerConsent: reloaded.consent }),
		).toBe("mismatch");
		expect(
			await inSession((session) => session.readOwnerConsent(TENANT, sponsor.requestId)),
		).toEqual({
			status: "absent",
		});
	});

	test("outcomes: UNIQUE(execution_key, attempt) without kind, one receipt, n+1 only after void", async () => {
		const a = foundationRequest(`req-outcome-a-${driver}`);
		const b = foundationRequest(`req-outcome-b-${driver}`);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(a));
			await session.insertRequest(requestRow(b));
		});
		const put = (row: SqliteGovernanceOutcomeRow) =>
			inSession((session) => session.insertOutcome(row));
		// Receipt first, void loses; void first, receipt loses. Kind cannot distinguish the attempt.
		expect((await put(outcomeRow(a, 0, "receipt"))).status).toBe("inserted");
		expect(await put(outcomeRow(a, 0, "void"))).toMatchObject({
			status: "attempt_taken",
			winner: { kind: "receipt" },
		});
		expect((await put(outcomeRow(b, 0, "void"))).status).toBe("inserted");
		expect(await put(outcomeRow(b, 0, "receipt"))).toMatchObject({
			status: "attempt_taken",
			winner: { kind: "void" },
		});
		// n+1 only after a durable void at n; a receipt-holding key admits no further receipt.
		expect(await put(outcomeRow(a, 1, "void"))).toEqual({ status: "prior_attempt_not_void" });
		expect(await put(outcomeRow(b, 2, "void"))).toEqual({ status: "prior_attempt_not_void" });
		expect((await put(outcomeRow(b, 1, "void"))).status).toBe("inserted");
		expect((await put(outcomeRow(b, 2, "receipt"))).status).toBe("inserted");
		expect(await put(outcomeRow(b, 3, "receipt"))).toMatchObject({
			status: "receipt_exists",
			winner: { attempt: 2 },
		});
		expect(
			await put({ ...outcomeRow(b, 0, "void"), payload_digest: "f".repeat(64), attempt: 5 }),
		).toEqual({
			status: "request_mismatch",
		});
		const read = await inSession((session) => session.readOutcomes(TENANT, `ek-${b.requestId}`));
		expect(
			read.status === "present" && read.row.map((row) => `${row.attempt}:${row.kind}`),
		).toEqual(["0:void", "1:void", "2:receipt"]);
	});

	test("the store's outcome answers agree with the pure foundation ledger", async () => {
		const request = foundationRequest(`req-ledger-${driver}`);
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
			const pureStatus = pure.ok ? "inserted" : pure.reason;
			expect<unknown[]>([attempt, kind, sql.status]).toEqual([attempt, kind, pureStatus]);
			if (pure.ok) ledger = pure.ledger;
		}
		expect(ledger.map((row: GovernanceFoundationOutcome) => `${row.attempt}:${row.kind}`)).toEqual([
			"0:void",
			"1:void",
			"2:receipt",
		]);
	});

	test("clock: a nonowner first decision cannot precede creation and can recover", async () => {
		const request = foundationRequest(`req-clock-floor-${driver}`);
		clockValue = 2_000;
		await inSession((session) => session.insertRequest(requestRow(request)));
		clockValue = 1_999;
		await expect(
			inSession((session) => session.insertApproval(approvalRow(request))),
		).rejects.toBeInstanceOf(SqliteGovernanceClockUnavailableError);
		expect(await inSession((session) => session.readApprovals(TENANT, request.requestId))).toEqual({
			status: "present",
			row: [],
		});
		clockValue = 2_000;
		expect(
			(await inSession((session) => session.insertApproval(approvalRow(request)))).status,
		).toBe("inserted");
		clockValue = 1_000;
	});

	test("clock: a regressing or non-finite reading is unavailable and rolls the transaction back", async () => {
		const request = foundationRequest(`req-clock-${driver}`);
		let readings = [1_000, 900];
		const regressing = () => readings.shift();
		await expect(
			withImmediateRetry(executor, async (tx) => {
				const session = await openSqliteGovernanceStoreSession(tx, {
					tablePrefix,
					clock: regressing,
				});
				await session.insertRequest(requestRow(request));
			}),
		).rejects.toBeInstanceOf(SqliteGovernanceClockUnavailableError);
		expect(await inSession((session) => session.readRequest(TENANT, request.requestId))).toEqual({
			status: "absent",
		});
		for (const bad of [
			() => Number.NaN,
			() => 1.5,
			() => -1,
			() => "1000",
			() => Promise.reject(new Error("authority clock unavailable")),
			() => {
				throw new Error("clock");
			},
		])
			await expect(
				withImmediateRetry(executor, async (tx) =>
					openSqliteGovernanceStoreSession(tx, { tablePrefix, clock: bad }),
				),
			).rejects.toBeInstanceOf(SqliteGovernanceClockUnavailableError);
		readings = [1_000, 1_000, 1_001];
		await withImmediateRetry(executor, async (tx) => {
			const session = await openSqliteGovernanceStoreSession(tx, {
				tablePrefix,
				clock: regressing,
			});
			expect(session.sealInstant()).toBe(1_000);
			expect(session.sealInstant()).toBe(1_001);
		});
	});

	test("a session requires a registered IMMEDIATE transaction", async () => {
		await expect(
			executor.transaction({ behavior: "immediate" }, async (tx) =>
				openSqliteGovernanceStoreSession(tx as never, { tablePrefix, clock }),
			),
		).rejects.toThrow("withLifecycleTransaction");
	});

	test("expiry resolver: fresh transaction, void-if-absent after deadline, never a receipt", async () => {
		const request = foundationRequest(`req-expiry-${driver}`);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(request));
			await session.transitionRequest({
				tenantId: TENANT,
				requestId: request.requestId,
				expectedRevision: 0,
				to: "sealed",
			});
		});
		const resolve = (now: number, gate = admitted) =>
			resolveSqliteGovernanceExpiry(executor, {
				tablePrefix,
				clock: () => now,
				gate,
				tenantId: TENANT,
				requestId: request.requestId,
			});
		expect(await resolve(DEADLINE - 1)).toEqual({ status: "not_expired" });
		const voided = await resolve(DEADLINE);
		expect(voided).toMatchObject({
			status: "void",
			wrote: true,
			outcome: { attempt: 0, kind: "void" },
		});
		const read = await inSession((session) => session.readRequest(TENANT, request.requestId));
		expect(read.status === "present" && read.row.status).toBe("void");
		expect(await resolve(DEADLINE + 5)).toMatchObject({ status: "void", wrote: false });
		// The effect's late receipt loses to the void on the same row.
		expect(
			await inSession((session) => session.insertOutcome(outcomeRow(request, 0, "receipt"))),
		).toMatchObject({
			status: "attempt_taken",
			winner: { kind: "void" },
		});
		const cancelled = foundationRequest(`req-expiry-cancel-${driver}`);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(cancelled));
			await session.transitionRequest({
				tenantId: TENANT,
				requestId: cancelled.requestId,
				expectedRevision: 0,
				to: "cancelled",
			});
		});
		expect(
			await resolveSqliteGovernanceExpiry(executor, {
				tablePrefix,
				clock: () => DEADLINE,
				gate: admitted,
				tenantId: TENANT,
				requestId: cancelled.requestId,
			}),
		).toEqual({ status: "terminal_without_outcome", state: "cancelled" });
		expect(
			await resolveSqliteGovernanceExpiry(executor, {
				tablePrefix,
				clock: () => DEADLINE,
				gate: admitted,
				tenantId: TENANT,
				requestId: "missing",
			}),
		).toEqual({ status: "absent" });
	});

	test("R2: a durable void or receipt replays before any clock decision; an earlier clock changes nothing", async () => {
		const resolveAt = (requestId: string, now: number, gate = admitted) =>
			resolveSqliteGovernanceExpiry(executor, {
				tablePrefix,
				clock: () => now,
				gate,
				tenantId: TENANT,
				requestId,
			});
		const snapshot = async (request: GovernanceFoundationRequest) => {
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
		// Durable void written by an expired resolve.
		const voided = foundationRequest(`r2-void-${driver}`);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(voided));
			await session.transitionRequest({
				tenantId: TENANT,
				requestId: voided.requestId,
				expectedRevision: 0,
				to: "sealed",
			});
		});
		expect(await resolveAt(voided.requestId, DEADLINE)).toMatchObject({
			status: "void",
			wrote: true,
		});
		const afterVoid = await snapshot(voided);
		expect(afterVoid).toEqual([["void", 2], ["0:void"]]);
		// The next resolver sees an EARLIER clock: still the durable void, nothing written.
		for (const now of [DEADLINE - 1, 0, DEADLINE + 10])
			expect(await resolveAt(voided.requestId, now)).toMatchObject({
				status: "void",
				wrote: false,
				outcome: { attempt: 0, kind: "void" },
			});
		expect(await snapshot(voided)).toEqual(afterVoid);
		// Restore admission still precedes the replay.
		expect(
			await resolveAt(voided.requestId, DEADLINE - 1, { admit: async () => "pending" }),
		).toEqual({
			status: "restore_admission_pending",
		});
		// Receipt control: a committed receipt replays at an earlier clock too.
		const applied = foundationRequest(`r2-receipt-${driver}`);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(applied));
			await session.insertOutcome(outcomeRow(applied, 0, "receipt"));
		});
		expect(await resolveAt(applied.requestId, DEADLINE - 1)).toMatchObject({
			status: "receipt",
			outcome: { kind: "receipt" },
		});
		// A void request whose durable void row is missing is an invariant failure: never
		// "not expired", never a new claim, at any clock.
		const broken = foundationRequest(`r2-broken-${driver}`);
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
		for (const now of [DEADLINE - 1, DEADLINE + 1])
			expect(await resolveAt(broken.requestId, now)).toEqual({ status: "unreadable" });
		expect(await snapshot(broken)).toEqual(before);
		expect(before).toEqual([["void", 1], []]);
	});

	test("attempt order: outcomes order numerically across 9/10/11; latest durable void replays, no implicit n+1", async () => {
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
			// A clock before the deadline: replay must not depend on it.
			resolveSqliteGovernanceExpiry(executor, {
				tablePrefix,
				clock: () => DEADLINE - 1,
				gate: admitted,
				tenantId: TENANT,
				requestId,
			});

		// Durable voids 0..11: numeric ascending, latest (11) replayed before the deadline.
		const voids = foundationRequest(`ao-voids-${driver}`);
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
		const receipt = foundationRequest(`ao-receipt-${driver}`);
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
		const request = foundationRequest(`req-restore-${driver}`);
		await inSession(async (session) => {
			await session.insertRequest(requestRow(request));
			await session.insertOutcome(outcomeRow(request, 0, "receipt"));
		});
		const pending: SqliteGovernanceAdmissionGate[] = [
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
				await resolveSqliteGovernanceExpiry(executor, {
					tablePrefix,
					clock: () => DEADLINE + 1,
					gate,
					tenantId: TENANT,
					requestId: request.requestId,
				}),
			).toEqual({ status: "restore_admission_pending" });
		// The helper never runs the read for a pending gate.
		let reads = 0;
		await inSession(async (session) => {
			for (const gate of pending)
				expect(
					await admitSqliteGovernanceRequest(gate, session, TENANT, request.requestId, async () => {
						reads += 1;
					}),
				).toEqual({ status: "restore_admission_pending" });
		});
		expect(reads).toBe(0);
		expect(
			await resolveSqliteGovernanceExpiry(executor, {
				tablePrefix,
				clock: () => DEADLINE + 1,
				gate: admitted,
				tenantId: TENANT,
				requestId: request.requestId,
			}),
		).toMatchObject({ status: "receipt", outcome: { kind: "receipt" } });
	});
});

describe("SQLite governance schema drift and single-writer races", () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-drift-"));
	const path = join(directory, "drift.sqlite");
	// The test's own connection for schema drift; each executor opens its own.
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
	const executor = createBunSqliteExecutor(path);
	const secondExecutor = createBunSqliteExecutor(path);
	afterAll(async () => {
		await executor.close();
		await secondExecutor.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const create = (prefix: string) => {
		for (const step of createSqliteGovernanceMigrations({ tablePrefix: prefix })) db.exec(step.sql);
		return sqliteGovernanceTableNames(prefix);
	};

	test("exact admission refuses every kind of drift", async () => {
		const drifts: [string, (names: ReturnType<typeof sqliteGovernanceTableNames>) => void][] = [
			["missing receipt index", (n) => db.exec(`DROP INDEX "${n.outcomeOneReceipt}"`)],
			[
				"non-partial receipt index",
				(n) => {
					db.exec(`DROP INDEX "${n.outcomeOneReceipt}"`);
					db.exec(
						`CREATE UNIQUE INDEX "${n.outcomeOneReceipt}" ON "${n.outcome}" (tenant_id, execution_key)`,
					);
				},
			],
			["extra column", (n) => db.exec(`ALTER TABLE "${n.request}" ADD COLUMN note TEXT`)],
			[
				"extra index",
				(n) => db.exec(`CREATE INDEX "${n.approval}_x" ON "${n.approval}" (decision)`),
			],
			[
				"trigger",
				(n) =>
					db.exec(
						`CREATE TRIGGER "${n.consent}_t" BEFORE UPDATE ON "${n.consent}" BEGIN SELECT 1; END`,
					),
			],
			[
				"weakened check",
				(n) => {
					db.exec(`DROP TABLE "${n.outcome}"`);
					db.exec(
						`CREATE TABLE "${n.outcome}" (tenant_id TEXT NOT NULL, execution_key TEXT NOT NULL, attempt INTEGER NOT NULL, kind TEXT NOT NULL, request_id TEXT NOT NULL, payload_digest TEXT NOT NULL, PRIMARY KEY (tenant_id, execution_key, attempt)) STRICT`,
					);
					db.exec(
						`CREATE UNIQUE INDEX "${n.outcomeOneReceipt}" ON "${n.outcome}" (tenant_id, execution_key) WHERE kind = 'receipt'`,
					);
				},
			],
			[
				"kind in the attempt key",
				(n) => {
					const original = createSqliteGovernanceMigrations({
						tablePrefix: n.request.slice(0, -"_governance_request".length),
					}).find((step) => step.name === n.outcome);
					db.exec(`DROP TABLE "${n.outcome}"`);
					db.exec(
						(original?.sql ?? "").replace(
							"PRIMARY KEY (tenant_id, execution_key, attempt)",
							"PRIMARY KEY (tenant_id, execution_key, attempt, kind)",
						),
					);
					db.exec(
						`CREATE UNIQUE INDEX "${n.outcomeOneReceipt}" ON "${n.outcome}" (tenant_id, execution_key) WHERE kind = 'receipt'`,
					);
				},
			],
		];
		let index = 0;
		for (const [label, drift] of drifts) {
			const prefix = `d${index++}`;
			drift(create(prefix));
			await expect(
				applySqliteGovernanceMigrations(executor, { tablePrefix: prefix }),
				label,
			).rejects.toBeInstanceOf(SqliteGovernanceSchemaError);
			await expect(
				withImmediateRetry(executor, async (tx) =>
					openSqliteGovernanceStoreSession(tx, { tablePrefix: prefix, clock: () => 1 }),
				),
				label,
			).rejects.toBeInstanceOf(SqliteGovernanceSchemaError);
		}
		// A missing table is never auto-admitted by a session; the migration creates it.
		await expect(
			withImmediateRetry(executor, async (tx) =>
				openSqliteGovernanceStoreSession(tx, { tablePrefix: "absent", clock: () => 1 }),
			),
		).rejects.toBeInstanceOf(SqliteGovernanceSchemaError);
	});

	test("the SQL constraints themselves refuse a second receipt and an unknown kind", async () => {
		const n = create("raw");
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "raw" });
		const request = foundationRequest("raw-1");
		await withImmediateRetry(executor, async (tx) => {
			const session = await openSqliteGovernanceStoreSession(tx, {
				tablePrefix: "raw",
				clock: () => 1,
			});
			await session.insertRequest(requestRow(request));
		});
		const insert = (attempt: number, kind: string) =>
			db
				.query(`INSERT INTO "${n.outcome}" VALUES (?, ?, ?, ?, ?, ?)`)
				.run(TENANT, "ek-raw-1", attempt, kind, "raw-1", request.payloadDigest);
		insert(0, "receipt");
		expect(() => insert(1, "receipt")).toThrow(/UNIQUE/);
		expect(() => insert(0, "void")).toThrow(/UNIQUE|PRIMARY/);
		expect(() => insert(2, "claim")).toThrow(/CHECK/);
		expect(() =>
			db.query(`UPDATE "${n.request}" SET status = 'refused' WHERE request_id = 'raw-1'`).run(),
		).toThrow(/CHECK/);
	});

	test("two connections: IMMEDIATE excludes the second writer; the loser re-reads the receipt winner", async () => {
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "race" });
		const request = foundationRequest("race-1");
		const open = (
			target: ParameterizedSqliteExecutor,
			work: (session: SqliteGovernanceStoreSession) => Promise<unknown>,
			attempts = 1,
		) =>
			withImmediateRetry(
				target,
				async (tx) =>
					work(
						await openSqliteGovernanceStoreSession(tx, { tablePrefix: "race", clock: () => 1_000 }),
					),
				{ attempts },
			);
		await open(executor, (session) => session.insertRequest(requestRow(request)));
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const effect = open(executor, async (session) => {
			await session.insertOutcome(outcomeRow(request, 0, "receipt"));
			entered();
			await held;
		});
		await inside;
		// While the effect holds BEGIN IMMEDIATE, the resolver's writer cannot start at all.
		const blocked = await open(secondExecutor, (session) =>
			session.insertOutcome(outcomeRow(request, 0, "void")),
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(isRetryableBusyError(blocked)).toBe(true);
		release();
		await effect;
		const loser = await open(secondExecutor, (session) =>
			session.insertOutcome(outcomeRow(request, 0, "void")),
		);
		expect(loser).toMatchObject({ status: "attempt_taken", winner: { kind: "receipt" } });
	});

	test("B1: a TEMP trigger or a differently cased main trigger is refused and never healed", async () => {
		const cases: [string, (n: ReturnType<typeof sqliteGovernanceTableNames>) => string][] = [
			[
				"temp trigger",
				(n) =>
					`CREATE TEMP TRIGGER "${n.request}_temp_t" BEFORE UPDATE ON "${n.request}" BEGIN SELECT RAISE(IGNORE); END`,
			],
			[
				"case-variant main trigger",
				(n) =>
					`CREATE TRIGGER "${n.request}_case_t" BEFORE UPDATE ON "${n.request.toUpperCase()}" BEGIN SELECT RAISE(IGNORE); END`,
			],
			[
				"case-variant temp trigger",
				(n) =>
					`CREATE TEMP TRIGGER "${n.outcome}_case_temp_t" BEFORE INSERT ON "${n.outcome.toUpperCase()}" BEGIN SELECT RAISE(IGNORE); END`,
			],
			["shadowing temp table", (n) => `CREATE TEMP TABLE "${n.consent.toUpperCase()}" (x TEXT)`],
		];
		let index = 0;
		for (const [label, drift] of cases) {
			const prefix = `b1x${index++}`;
			await applySqliteGovernanceMigrations(executor, { tablePrefix: prefix });
			const names = sqliteGovernanceTableNames(prefix);
			const statement = drift(names);
			// TEMP objects belong to one connection: create the drift on the executor's own.
			await executor.query(statement);
			const attached = async () =>
				(
					await executor.query(
						`SELECT name FROM main.sqlite_schema WHERE type IN ('trigger', 'table') AND name LIKE ? COLLATE NOCASE UNION ALL SELECT name FROM temp.sqlite_schema WHERE name LIKE ? COLLATE NOCASE`,
						[`%${prefix}%_t`, `%${prefix}%`],
					)
				).rows.length;
			const before = await attached();
			expect(before, label).toBeGreaterThan(0);
			await expect(
				assertSqliteGovernanceSchema(executor, { tablePrefix: prefix }),
				label,
			).rejects.toBeInstanceOf(SqliteGovernanceSchemaError);
			await expect(
				applySqliteGovernanceMigrations(executor, { tablePrefix: prefix }),
				label,
			).rejects.toBeInstanceOf(SqliteGovernanceSchemaError);
			await expect(
				withImmediateRetry(executor, async (tx) =>
					openSqliteGovernanceStoreSession(tx, { tablePrefix: prefix, clock: () => 1 }),
				),
				label,
			).rejects.toBeInstanceOf(SqliteGovernanceSchemaError);
			// The migration neither dropped the attachment nor recreated anything.
			expect(await attached(), label).toBe(before);
		}
	});

	test("B2: invalidation and terminal refusal are indivisible; markers block seal, apply and receipt", async () => {
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "b2" });
		const run = <T>(
			target: ParameterizedSqliteExecutor,
			work: (session: SqliteGovernanceStoreSession) => Promise<T>,
			attempts = 10,
		) =>
			withImmediateRetry(
				target,
				async (tx) =>
					work(
						await openSqliteGovernanceStoreSession(tx, { tablePrefix: "b2", clock: () => 1_000 }),
					),
				{ attempts },
			);
		const prepare = async (id: string) => {
			const request = foundationRequest(id, "owner");
			await run(executor, async (session) => {
				await session.insertRequest(requestRow(request));
				expect((await session.insertOwnerConsent(consentRow(request))).status).toBe("inserted");
			});
			return request;
		};
		const status = async (id: string) => {
			const read = await run(executor, (session) => session.readRequest(TENANT, id));
			return read.status === "present"
				? [read.row.status, read.row.refusal_code, read.row.cas_revision]
				: read.status;
		};

		// 1. Stale seal: the other connection read revision 0, invalidation commits, the seal loses.
		const stale = await prepare("b2-stale");
		const seen = await run(secondExecutor, (session) =>
			session.readRequest(TENANT, stale.requestId),
		);
		const seenRevision = seen.status === "present" ? seen.row.cas_revision : -1;
		const invalidated = await run(executor, (session) =>
			session.invalidateOwnerConsent(TENANT, stale.requestId, "PRIOR_STATE_MISMATCH"),
		);
		expect(invalidated).toMatchObject({
			status: "invalidated",
			request: { status: "refused", refusal_code: "OWNER_CONSENT_MISMATCH", cas_revision: 1 },
		});
		for (const expectedRevision of [seenRevision, seenRevision + 1])
			expect(
				await run(secondExecutor, (session) =>
					session.transitionRequest({
						tenantId: TENANT,
						requestId: stale.requestId,
						expectedRevision,
						to: "sealed",
					}),
				),
			).toEqual({ status: "conflict" });
		expect(await status(stale.requestId)).toEqual(["refused", "OWNER_CONSENT_MISMATCH", 1]);
		// Write-once: a later invalidation keeps the first reason; the binding is untouched.
		expect(
			await run(executor, (session) =>
				session.invalidateOwnerConsent(TENANT, stale.requestId, "EXPIRED"),
			),
		).toEqual({ status: "already_invalidated", reason: "PRIOR_STATE_MISMATCH" });
		const stored = await run(executor, (session) =>
			session.readOwnerConsent(TENANT, stale.requestId),
		);
		if (stored.status !== "present") throw new Error("consent missing");
		const { invalidation_reason, ...binding } = stored.row;
		expect(invalidation_reason).toBe("PRIOR_STATE_MISMATCH");
		expect(binding).toEqual({ ...consentRow(stale), created_at: 1_000 });
		// Pure rehydration of the stored row is a terminal mismatch.
		const rebuilt = reconstructGovernanceFoundationOwnerConsent(stored.row);
		expect(
			rebuilt.ok &&
				governanceFoundationConsentStanding({ ...stale, ownerConsent: rebuilt.consent }),
		).toBe("mismatch");
		expect(
			await run(executor, (session) => session.insertOutcome(outcomeRow(stale, 0, "receipt"))),
		).toEqual({ status: "consent_invalidated" });

		// 2. Invalidation waits for a seal holding the write lock, then refuses the SEALED request;
		// no receipt or `applied` transition can follow.
		const sealedFirst = await prepare("b2-sealed");
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const seal = run(executor, async (session) => {
			const result = await session.transitionRequest({
				tenantId: TENANT,
				requestId: sealedFirst.requestId,
				expectedRevision: 0,
				to: "sealed",
			});
			entered();
			await held;
			return result;
		});
		await inside;
		const blocked = await run(
			secondExecutor,
			(session) =>
				session.invalidateOwnerConsent(TENANT, sealedFirst.requestId, "OWNER_CONSENT_MISMATCH"),
			1,
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(isRetryableBusyError(blocked)).toBe(true);
		release();
		expect((await seal).status).toBe("updated");
		expect(
			await run(secondExecutor, (session) =>
				session.invalidateOwnerConsent(TENANT, sealedFirst.requestId, "OWNER_CONSENT_MISMATCH"),
			),
		).toMatchObject({ status: "invalidated", request: { status: "refused", cas_revision: 2 } });
		expect(
			await run(executor, (session) =>
				session.insertOutcome(outcomeRow(sealedFirst, 0, "receipt")),
			),
		).toEqual({ status: "consent_invalidated" });
		expect(
			await run(executor, (session) =>
				session.transitionRequest({
					tenantId: TENANT,
					requestId: sealedFirst.requestId,
					expectedRevision: 2,
					to: "applied",
				}),
			),
		).toEqual({ status: "conflict" });

		// 3. Defence in depth: a marker written outside the store (request left open) still blocks
		// `sealed`, `applied` and a receipt, and its reason is the one kept.
		const raw = await prepare("b2-raw");
		const names = sqliteGovernanceTableNames("b2");
		db.query(
			`UPDATE "${names.consent}" SET invalidation_reason = 'EXPIRED' WHERE request_id = ?`,
		).run(raw.requestId);
		expect(await status(raw.requestId)).toEqual(["open", null, 0]);
		expect(
			await run(executor, (session) =>
				session.transitionRequest({
					tenantId: TENANT,
					requestId: raw.requestId,
					expectedRevision: 0,
					to: "sealed",
				}),
			),
		).toEqual({ status: "conflict" });
		expect(
			await run(executor, (session) => session.insertOutcome(outcomeRow(raw, 0, "receipt"))),
		).toEqual({ status: "consent_invalidated" });
		expect(
			await run(executor, (session) =>
				session.invalidateOwnerConsent(TENANT, raw.requestId, "OWNER_CONSENT_MISMATCH"),
			),
		).toEqual({ status: "already_invalidated", reason: "EXPIRED" });
		// A void is still allowed: expiry can settle the request without an effect.
		expect(
			(await run(executor, (session) => session.insertOutcome(outcomeRow(raw, 0, "void")))).status,
		).toBe("inserted");

		// 4. A terminal request cannot be invalidated after the fact, and a request without consent
		// has nothing to invalidate.
		const cancelled = await prepare("b2-cancel");
		await run(executor, (session) =>
			session.transitionRequest({
				tenantId: TENANT,
				requestId: cancelled.requestId,
				expectedRevision: 0,
				to: "cancelled",
			}),
		);
		expect(
			await run(executor, (session) =>
				session.invalidateOwnerConsent(TENANT, cancelled.requestId, "EXPIRED"),
			),
		).toEqual({ status: "request_terminal", state: "cancelled" });
		expect(
			await run(executor, (session) =>
				session.invalidateOwnerConsent(TENANT, "missing", "EXPIRED"),
			),
		).toEqual({ status: "absent" });

		// 5. Recovery needs a new request; the invalidated one stays refused.
		const replacement = await prepare("b2-stale-retry");
		expect(
			(
				await run(executor, (session) =>
					session.transitionRequest({
						tenantId: TENANT,
						requestId: replacement.requestId,
						expectedRevision: 0,
						to: "sealed",
					}),
				)
			).status,
		).toBe("updated");
		expect(await status(stale.requestId)).toEqual(["refused", "OWNER_CONSENT_MISMATCH", 1]);
	});

	test("two connections: stale cancel loses to a committed seal, and vice versa", async () => {
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "cas" });
		const run = (
			target: ParameterizedSqliteExecutor,
			work: (session: SqliteGovernanceStoreSession) => Promise<unknown>,
		) =>
			withImmediateRetry(target, async (tx) =>
				work(
					await openSqliteGovernanceStoreSession(tx, { tablePrefix: "cas", clock: () => 1_000 }),
				),
			);
		for (const [first, second] of [
			["sealed", "cancelled"],
			["cancelled", "sealed"],
		] as const) {
			const request = foundationRequest(`cas-${first}`);
			await run(executor, (session) => session.insertRequest(requestRow(request)));
			// Both sides read revision 0 before either writes.
			const a = await run(executor, (session) => session.readRequest(TENANT, request.requestId));
			const b = await run(secondExecutor, (session) =>
				session.readRequest(TENANT, request.requestId),
			);
			const revision = (read: unknown) =>
				(read as { row: { cas_revision: number } }).row.cas_revision;
			expect(
				await run(executor, (session) =>
					session.transitionRequest({
						tenantId: TENANT,
						requestId: request.requestId,
						expectedRevision: revision(a),
						to: first,
					}),
				),
			).toMatchObject({ status: "updated" });
			expect(
				await run(secondExecutor, (session) =>
					session.transitionRequest({
						tenantId: TENANT,
						requestId: request.requestId,
						expectedRevision: revision(b),
						to: second,
					}),
				),
			).toEqual({ status: "conflict" });
		}
	});

	test("unreadable rows are reported as data, not repaired", async () => {
		const n = create("bad");
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "bad" });
		const request = foundationRequest("bad-1");
		const row = requestRow(request);
		// A structurally valid row whose payload is not a governance payload still decodes: the store
		// stores canonical text, and judging payload meaning is the foundation's job, not the store's.
		db.query(
			`INSERT INTO "${n.request}" (${Object.keys(row).join(", ")}, created_at, status, refusal_code, cas_revision, updated_at) VALUES (${Object.keys(
				row,
			)
				.map(() => "?")
				.join(", ")}, 5, 'open', NULL, 0, 5)`,
		).run(...(Object.values(row) as SqlValue[] as never[]));
		db.query(`UPDATE "${n.request}" SET payload_json = '{"x":1}' WHERE request_id = 'bad-1'`).run();
		db.query(
			`INSERT INTO "${n.consent}" VALUES (?, 'bad-1', ?, 'project', 'p1', 'inc-1', 'user', 'owen', 'or-1', 'p7', 'tr-1', 'rule-1', 'g3', 5, NULL)`,
		).run(TENANT, request.payloadDigest);
		await withImmediateRetry(executor, async (tx) => {
			const session = await openSqliteGovernanceStoreSession(tx, {
				tablePrefix: "bad",
				clock: () => 10,
			});
			// Still decodes: the store is not the authority on payload meaning; the foundation is.
			expect((await session.readRequest(TENANT, "bad-1")).status).toBe("present");
		});
		db.exec(`PRAGMA ignore_check_constraints = ON`);
		db.query(
			`UPDATE "${n.request}" SET payload_json = 'not json' WHERE request_id = 'bad-1'`,
		).run();
		db.query(`UPDATE "${n.consent}" SET created_at = -1 WHERE request_id = 'bad-1'`).run();
		db.query(
			`INSERT INTO "${n.approval}" VALUES (?, 'bad-1', 'user', 'carol', 'maybe', ?, 'p7', 'tr-1', 'rule-1', 'g3', ?, 1)`,
		).run(TENANT, request.payloadDigest, "c".repeat(64));
		db.query(`INSERT INTO "${n.outcome}" VALUES (?, 'ek-bad-1', 0, 'claim', 'bad-1', ?)`).run(
			TENANT,
			request.payloadDigest,
		);
		db.exec(`PRAGMA ignore_check_constraints = OFF`);
		await withImmediateRetry(executor, async (tx) => {
			const session = await openSqliteGovernanceStoreSession(tx, {
				tablePrefix: "bad",
				clock: () => 10,
			});
			expect(await session.readRequest(TENANT, "bad-1")).toEqual({ status: "unreadable" });
			expect(await session.readOwnerConsent(TENANT, "bad-1")).toEqual({ status: "unreadable" });
			expect(await session.readApprovals(TENANT, "bad-1")).toEqual({ status: "unreadable" });
			expect(await session.readOutcomes(TENANT, "ek-bad-1")).toEqual({ status: "unreadable" });
		});
	});
});
