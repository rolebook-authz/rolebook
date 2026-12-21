/**
 * The bound tenancy kit contract (Freeze B): one set of cases, run per dialect over a real world
 * (`tests/tenancy-fixture.ts`). Every case drives the real kit, the real membership bridge and the
 * real binding ledger, armed offline with the real Wave 2 R19 journal, reconciler and first-admission
 * writer; the only seam is the scope-facts source a case installs on purpose.
 */
import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { mutationTransactionPort } from "@rolebook/sharing/internal/transaction-runtime";
import { RolebookConfigurationError } from "../src/errors.js";
import { resolveTables } from "../src/tables.js";
import { BOUND_REFUSED_ROUTES, MAX_BOUND_PARTICIPANTS } from "../src/tenancy-contract.js";
import {
	admit,
	assertAuthDatabase,
	assertAuthModels,
	boundOperator,
	kitMode,
	runAdmitted,
	scopePolicy,
	tenancyOrmRunnerOf,
	tenantForAdmission,
} from "../src/tenancy-kit.js";
import type { ScopeFacts, TenancyRuntimeSeams } from "../src/tenancy-runtime.js";
import {
	mandate,
	OTHER_TENANT,
	selectionFor,
	type TenancyWorld as SqliteWorld,
	TENANT,
	USERS,
	type WorldInput,
} from "./tenancy-fixture.js";

export type WorldRunner = (
	input: WorldInput,
	run: (world: SqliteWorld) => Promise<void>,
) => Promise<void>;

type Outcome = { readonly ok?: boolean; readonly code?: string };
type Sharing = Awaited<ReturnType<SqliteWorld["sharing"]>> & {
	execute(command: object): Promise<Outcome>;
	authorize(input: object): Promise<{ readonly allowed: boolean }>;
	listAccessible(input: object): Promise<{
		readonly resources: readonly { readonly resource: ResourceRef }[];
		readonly nextCursor?: string;
	}>;
	auditHistory(input: object): Promise<{ readonly code?: string }>;
};

/** The rejection of `promise`, which must reject. */
export async function rejection(promise: Promise<unknown>): Promise<Error & { code?: string }> {
	try {
		await promise;
	} catch (error) {
		return error as Error & { code?: string };
	}
	throw new Error("expected a rejection");
}

const later = () => new Date(Date.now() + 3_600_000);
const grant = (resource: ResourceRef, subject: string, key: string, role = "viewer") => ({
	kind: "grantRole",
	resource,
	subject: { type: "user", id: subject },
	role,
	idempotencyKey: key,
});
const read = (resource: ResourceRef) => ({ resource, action: "read" });

export function defineTenancyContract(
	dialect: "postgres" | "sqlite",
	withWorld: WorldRunner,
): void {
	describe.each(["single", "membership-table"] as const)(
		`bound tenancy contract: ${dialect} %s`,
		(mode) => {
			const world = (
				run: (world: SqliteWorld) => Promise<void>,
				seams?: TenancyRuntimeSeams,
				armed = true,
			) => withWorld({ mode, armed, ...(seams === undefined ? {} : { seams }) }, run);
			/** The old incarnations of an enrolled user, as the mode's source records them. */
			const enrolled = (user: string) =>
				mode === "single"
					? { oldM: null, oldU: `inc-${user}` }
					: { oldM: `tenure-${user}`, oldU: null };
			const sharing = async (w: SqliteWorld, actor: string, tenant = TENANT) =>
				(await w.sharing(actor, tenant)) as unknown as Sharing;

			describe("admission", () => {
				test("an eligible actor is admitted to the selected tenant, with a private ticket", () =>
					world(async (w) => {
						const admission = await w.admit(USERS.owner);
						if (admission.status !== "ready") throw new Error("not admitted");
						expect(admission.actor).toBe(USERS.owner);
						expect(admission.tenant).toBe(TENANT);
						expect(Object.isFrozen(admission)).toBe(true);
						expect(Object.isFrozen(admission.ticket)).toBe(true);
						expect(Object.getPrototypeOf(admission.ticket)).toBeNull();
						expect(Reflect.ownKeys(admission.ticket)).toEqual([]);
						expect(kitMode(w.kit)).toBe(mode);
					}));

				test("an ineligible or unknown actor, and a malformed one, are not admitted", () =>
					world(async (w) => {
						expect((await w.admit(USERS.outsider)).status).toBe("no_active_organization");
						expect((await w.admit("u-nobody")).status).toBe("no_active_organization");
						expect((await w.admit("")).status).toBe("no_active_organization");
						expect(
							(await admit(w.kit, { actor: 7 as never }, selectionFor(mode, TENANT))).status,
						).toBe("no_active_organization");
					}));

				test("a suspended actor is not admitted, and is again once reinstated", () =>
					world(async (w) => {
						await w.writer.suspend(USERS.member);
						expect((await w.admit(USERS.member)).status).toBe("no_active_organization");
						await w.writer.reinstate(USERS.member);
						expect((await w.admit(USERS.member)).status).toBe("ready");
					}));

				test("selection: the pinned or routed tenant only, never the session's organization", () =>
					world(async (w) => {
						const session = { actor: USERS.owner, activeOrganizationId: OTHER_TENANT };
						const bySession = await admit(w.kit, session, { kind: "session" });
						const routedAway = await admit(w.kit, session, { kind: "route", tenantId: "nowhere" });
						const active = await admit(w.kit, session, {
							kind: "active",
							resolveTenant: async () => TENANT,
						});
						const malformed = await admit(w.kit, session, {
							kind: "active",
							resolveTenant: async () => "",
						});
						expect(routedAway.status).toBe("no_active_organization");
						expect(malformed.status).toBe(mode === "single" ? "ready" : "no_active_organization");
						if (mode === "single") {
							// The deployment's one tenant, whatever the session or resolver says.
							expect(bySession.status === "ready" && bySession.tenant).toBe(TENANT);
							expect(active.status === "ready" && active.tenant).toBe(TENANT);
						} else {
							expect(bySession.status).toBe("no_active_organization");
							expect(active.status === "ready" && active.tenant).toBe(TENANT);
							const other = await admit(w.kit, session, { kind: "route", tenantId: OTHER_TENANT });
							expect(other.status === "ready" && other.tenant).toBe(OTHER_TENANT);
							const member = await admit(
								w.kit,
								{ actor: USERS.member },
								{
									kind: "route",
									tenantId: OTHER_TENANT,
								},
							);
							expect(member.status).toBe("no_active_organization");
						}
					}));
			});

			describe("tickets", () => {
				test("a ticket works only on the kit that minted it, and dies with the kit", () =>
					world(async (w) => {
						const admission = await w.admit(USERS.owner);
						if (admission.status !== "ready") throw new Error("not admitted");
						expect(await runAdmitted(w.kit, admission.ticket, async () => 42)).toBe(42);
						expect(scopePolicy(w.kit, admission.ticket)).toMatch(/\S/);
						expect(scopePolicy(w.kit, admission.ticket)).toBe(scopePolicy(w.kit, admission.ticket));
						const forged = Object.freeze(Object.create(null));
						expect((await rejection(runAdmitted(w.kit, forged, async () => 1))).code).toBe(
							"FOREIGN_KIT",
						);
						expect(() => tenantForAdmission({}, admission.ticket)).toThrow(
							RolebookConfigurationError,
						);
						await w.kit.close();
						expect(
							(await rejection(runAdmitted(w.kit, admission.ticket, async () => 1))).code,
						).toBe("KIT_CLOSED");
					}));

				test("work outside an admission frame is refused by the bridge (NO_INVOCATION)", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-direct");
						const direct = w.kit.sharing.forTenant({
							tenantId: TENANT,
							actor: { type: "user", id: USERS.owner },
						} as never) as unknown as Sharing;
						expect((await rejection(direct.authorize(read(doc)))).code).toBe("NO_INVOCATION");
					}));

				test("an admitted frame refuses a call for another actor or tenant (PIN_MISMATCH)", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-pin");
						const admission = await w.admit(USERS.owner);
						if (admission.status !== "ready") throw new Error("not admitted");
						const other = w.kit.sharing.forTenant({
							tenantId: TENANT,
							actor: { type: "user", id: USERS.member },
						} as never) as unknown as Sharing;
						const error = await rejection(
							runAdmitted(w.kit, admission.ticket, () => other.authorize(read(doc))),
						);
						expect(error.code).toBe("PIN_MISMATCH");
					}));

				test("the bound facade carries the direct operations only", () =>
					world(async (w) => {
						const facade = (await w.sharing(USERS.owner)) as unknown as Record<string, unknown>;
						expect(Object.getPrototypeOf(facade)).toBeNull();
						expect(Object.isFrozen(facade)).toBe(true);
						expect(Object.keys(facade)).toContain("authorize");
						expect(Object.keys(facade)).toContain("execute");
						expect(Object.keys(facade)).not.toContain("forTenant");
					}));
			});

			describe("per-call re-verification", () => {
				test("an admitted actor's later suspension fails every call closed, before any SQL write", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-suspend");
						const owner = await sharing(w, USERS.owner);
						expect((await owner.execute(grant(doc, USERS.member, "g1"))).code).toBe("APPLIED");
						const member = await sharing(w, USERS.member);
						expect((await member.authorize(read(doc))).allowed).toBe(true);
						await w.writer.suspend(USERS.member);
						const refused = await rejection(member.authorize(read(doc)));
						expect(refused.code).toBe("EVIDENCE_MISSING");
						expect(refused.message).toContain("source_missing");
						expect(
							(
								await rejection(
									member.execute({ kind: "leave", resource: doc, idempotencyKey: "l1" }),
								)
							).code,
						).toBe("EVIDENCE_MISSING");
						await w.writer.reinstate(USERS.member);
						expect((await member.authorize(read(doc))).allowed).toBe(true);
					}));

				test("a changed incarnation fails the admitted actor closed (incarnation_mismatch)", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-incarnation");
						const owner = await sharing(w, USERS.owner);
						if (mode === "single") await w.writer.setIncarnation(USERS.owner, "other");
						else await w.writer.rejoin(USERS.owner, TENANT, "tenure-again");
						const refused = await rejection(owner.authorize(read(doc)));
						expect(refused.code).toBe("EVIDENCE_MISSING");
						expect((await w.admit(USERS.owner)).status).toBe("no_active_organization");
					}));

				test("a deleted user fails closed, and a broken ledger fails every call closed", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-ledger");
						const owner = await sharing(w, USERS.owner);
						const member = await sharing(w, USERS.member);
						await w.writer.deleteUser(USERS.member);
						expect((await rejection(member.authorize(read(doc)))).code).toBe("EVIDENCE_MISSING");
						await w.writer.breakLedger();
						expect(await rejection(owner.authorize(read(doc)))).toBeInstanceOf(Error);
						expect((await w.admit(USERS.owner)).status).toBe("no_active_organization");
					}));
			});

			describe("participants", () => {
				test("an ineligible or non-user participant is refused inside the write", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-participants");
						const owner = await sharing(w, USERS.owner);
						const outsider = await rejection(owner.execute(grant(doc, USERS.outsider, "g-out")));
						expect(outsider.code).toBe("EVIDENCE_MISSING");
						const group = await rejection(
							owner.execute({ ...grant(doc, "g", "g-group"), subject: { type: "group", id: "g" } }),
						);
						expect(group.code).toBe("EVIDENCE_MISSING");
						expect(group.message).toContain("subject_kind");
						// Nothing was written for either refusal.
						expect((await owner.execute(grant(doc, USERS.member, "g-ok"))).code).toBe("APPLIED");
					}));

				test("a granted membership replays without a second write", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-replay");
						const owner = await sharing(w, USERS.owner);
						expect((await owner.execute(grant(doc, USERS.member, "g1"))).code).toBe("APPLIED");
						expect((await owner.execute(grant(doc, USERS.member, "g1"))).code).toBe(
							"ALREADY_APPLIED",
						);
					}));
			});

			describe("routes", () => {
				test("the refused routes are fixed, and the participant limit is the bridge's", () => {
					expect([...BOUND_REFUSED_ROUTES]).toEqual([
						"emailInvitation",
						"crossTenantMove",
						"thirdPartyTransfer",
						"mutationHooks",
						"nestedLifecycle",
					]);
					expect(Object.isFrozen(BOUND_REFUSED_ROUTES)).toBe(true);
					expect(MAX_BOUND_PARTICIPANTS).toBe(64);
				});

				test("an email invitation is refused; a subject invitation is issued", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-invite");
						const owner = await sharing(w, USERS.owner);
						const email = await rejection(
							owner.execute({
								kind: "issueInvitation",
								resource: doc,
								recipient: { type: "email", email: "someone@example.test" },
								role: "viewer",
								expiresAt: later(),
								idempotencyKey: "i-email",
							}),
						);
						expect(email.code).toBe("UNSUPPORTED_ROUTE");
						expect(email.message).toContain("emailInvitation");
						const subject = await owner.execute({
							kind: "issueInvitation",
							resource: doc,
							recipient: { type: "subject", subject: { type: "user", id: USERS.recipient } },
							role: "viewer",
							expiresAt: later(),
							idempotencyKey: "i-subject",
						});
						expect(subject.code).toBe("APPLIED");
					}));

				test("only the owner transfers ownership; a third party never does (D2)", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-transfer");
						const owner = await sharing(w, USERS.owner);
						await owner.execute(grant(doc, USERS.member, "g-mgr", "manager"));
						const member = await sharing(w, USERS.member);
						const transfer = (to: string, key: string) => ({
							kind: "transferOwnership",
							resource: doc,
							to: { type: "user", id: to },
							formerOwnerRole: "viewer",
							idempotencyKey: key,
						});
						// Sharing refuses a third party's transfer before any effect.
						expect((await member.execute(transfer(USERS.second, "t-third"))).ok).toBe(false);
						expect((await member.execute(transfer(USERS.owner, "t-same"))).ok).toBe(false);
						expect((await owner.execute(transfer(USERS.second, "t-own"))).code).toBe("APPLIED");
						// The former owner's replay verifies its journaled row; a third party's does not apply.
						expect((await owner.execute(transfer(USERS.second, "t-own"))).code).toBe(
							"ALREADY_APPLIED",
						);
						expect((await member.execute(transfer(USERS.second, "t-own"))).ok).toBe(false);
						const second = await sharing(w, USERS.second);
						expect((await second.authorize({ resource: doc, action: "write" })).allowed).toBe(true);
						// The new owner's same-owner no-op replays without a write.
						expect((await second.execute(transfer(USERS.second, "t-self"))).ok).toBe(true);
						expect(
							await w.query(
								`SELECT native_key FROM ${w.tables.rec}action WHERE kind = 'transferOwnership' ORDER BY native_key`,
							),
						).toEqual(expect.arrayContaining([{ native_key: "t-own" }]));
					}));
			});

			describe("lifecycle and listing", () => {
				test("initialize binds the owner; listing and audit run through the strict page", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-list-1");
						await w.createDocument("d-list-2");
						const owner = await sharing(w, USERS.owner);
						const page = await owner.listAccessible({
							type: "document",
							action: "read",
							limit: 10,
						});
						expect(page.resources.map((entry) => entry.resource.id).sort()).toEqual([
							"d-list-1",
							"d-list-2",
						]);
						const history = await owner.auditHistory({ resource: doc, limit: 5 });
						expect(history.code).toBe("LISTED");
						const member = await sharing(w, USERS.member);
						const none = await member.listAccessible({
							type: "document",
							action: "read",
							limit: 10,
						});
						expect(none.resources).toEqual([]);
					}));

				test("initializing for an ineligible owner is refused and writes nothing", () =>
					world(async (w) => {
						expect((await rejection(w.createDocument("d-outsider", USERS.outsider))).code).toBe(
							"EVIDENCE_MISSING",
						);
						const owner = await sharing(w, USERS.owner);
						const page = await owner.listAccessible({
							type: "document",
							action: "read",
							limit: 10,
						});
						expect(page.resources).toEqual([]);
					}));
			});

			describe("Wave 2 R19: journal", () => {
				test("every keyed completion journals once; initialization journals nothing (E7)", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-journal");
						const actions = () =>
							w.query(`SELECT namespace, kind, native_key, actor FROM ${w.tables.rec}action`);
						expect(await actions()).toEqual([]);
						const owner = await sharing(w, USERS.owner);
						expect((await owner.execute(grant(doc, USERS.member, "g-j"))).code).toBe("APPLIED");
						// The replay verifies the stored row and writes nothing.
						expect((await owner.execute(grant(doc, USERS.member, "g-j"))).code).toBe(
							"ALREADY_APPLIED",
						);
						expect(await actions()).toEqual([
							{ namespace: "mutation", kind: "grantRole", native_key: "g-j", actor: USERS.owner },
						]);
					}));

				test("a completion that meets a conflicting journal row is refused (EVIDENCE_MISSING)", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-conflict");
						const owner = await sharing(w, USERS.owner);
						expect((await owner.execute(grant(doc, USERS.member, "g-first"))).code).toBe("APPLIED");
						// A foreign row already holds the next key, with other contents.
						const [row] = await w.query(`SELECT * FROM ${w.tables.rec}action`);
						if (row === undefined) throw new Error("no journal row");
						const copy: Record<string, unknown> = {
							...row,
							native_key: "g-taken",
							operation_id: `${String(row.operation_id)}x`,
						};
						const columns = Object.keys(copy);
						await w.query(
							`INSERT INTO ${w.tables.rec}action (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
							columns.map((column) => copy[column]),
						);
						const refused = await owner.execute(grant(doc, USERS.recipient, "g-taken")).then(
							(outcome) => outcome as Outcome,
							(error: unknown) => error as { code?: string },
						);
						expect(refused.code).not.toBe("APPLIED");
						expect(
							JSON.stringify(refused, (_, v: unknown) => (typeof v === "bigint" ? String(v) : v)),
						).toContain("EVIDENCE_MISSING");
					}));

				test("an issued subject invitation is linked, and settles at acceptance", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-link");
						const owner = await sharing(w, USERS.owner);
						const issued = (await owner.execute({
							kind: "issueInvitation",
							resource: doc,
							recipient: { type: "subject", subject: { type: "user", id: USERS.recipient } },
							role: "viewer",
							expiresAt: later(),
							idempotencyKey: "i-link",
						})) as Outcome & { invitation?: { id: string }; token?: string };
						expect(issued.code).toBe("APPLIED");
						const links = () => w.query(`SELECT settlement FROM ${w.tables.rec}invitation`);
						expect(await links()).toEqual([{ settlement: null }]);
						const revoked = await owner.execute({
							kind: "revokeInvitation",
							resource: doc,
							invitationId: issued.invitation?.id,
							idempotencyKey: "i-revoke",
						});
						expect(revoked.code).toBe("APPLIED");
						const [link] = (await links()) as [{ settlement: string | null }];
						expect(link.settlement).toEqual(expect.any(String));
					}));

				test("an effect without its native idempotency key is refused before SQL (E1)", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-e1");
						const owner = await sharing(w, USERS.owner);
						const { idempotencyKey: _, ...keyless } = grant(doc, USERS.member, "unused");
						expect((await owner.execute(keyless)).ok).toBe(false);
						type Tx = {
							query(sql: string, values: readonly unknown[]): Promise<{ rows: unknown[] }>;
						};
						const adapter = w.kit.adapters.document as unknown as {
							withLifecycleTransaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
							resourceDeletedInTransaction(tx: Tx, input: object): Promise<unknown>;
						};
						let called = false;
						const lifecycle = {
							tenantId: TENANT,
							resourceId: "d-e1",
							actor: { type: "user", id: USERS.owner },
							requiredEligibleSubjects: [],
							occurredAt: new Date(),
							expectedResourceVersion: "1",
							expectedSharingRevision: "0",
						};
						const remove = (input: object) =>
							adapter.withLifecycleTransaction((tx) =>
								adapter.resourceDeletedInTransaction(tx, {
									...input,
									async deleteResource() {
										called = true;
										const deleted = await tx.query(
											`DELETE FROM ${w.tables.documents} WHERE tenant_id = '${TENANT}' AND id = 'd-e1' AND version = '1' RETURNING 1`,
											[],
										);
										return deleted.rows.length === 1 ? "applied" : "conflict";
									},
								}),
							);
						for (const input of [
							lifecycle,
							{ ...lifecycle, idempotencyKey: "del-1" },
							{ ...lifecycle, idempotencyFingerprint: "fp-delete" },
						])
							// Refused before any effect: by the kit's dispatch (EVIDENCE_MISSING), or earlier by
							// the adapter's own lifecycle idempotency read, which cannot bind a missing key.
							expect(await rejection(remove(input))).toBeInstanceOf(Error);
						expect(called).toBe(false);
						expect(await w.query(`SELECT 1 FROM ${w.tables.rec}action`)).toEqual([]);
						// With both, the delete applies and journals once in its lifecycle namespace.
						expect(
							await remove({
								...lifecycle,
								idempotencyKey: "del-1",
								idempotencyFingerprint: "fp-delete",
							}),
						).toBe("applied");
						expect(
							await w.query(`SELECT namespace, kind, native_key FROM ${w.tables.rec}action`),
						).toEqual([{ namespace: "lifecycle:delete", kind: "delete", native_key: "del-1" }]);
					}));

				test("an unarmed kit reads but refuses every effect; arming opens it once", () =>
					world(
						async (w) => {
							const refused = await rejection(w.createDocument("d-unarmed"));
							expect(refused.code).toBe("EVIDENCE_MISSING");
							expect(refused.message).toContain("unarmed");
							// Arming requires empty Sharing and resource state: the refused row goes first.
							await w.query(`DELETE FROM ${w.tables.documents}`);
							const owner = await sharing(w, USERS.owner);
							expect(
								(await owner.authorize(read({ type: "document", id: "d-unarmed" }))).allowed,
							).toBe(false);
							expect(
								(await rejection(w.operator.admitFirst({ tenantId: TENANT, subjectId: "x" }))).code,
							).toBe("INVALID_OPTIONS");
							expect(
								(
									await rejection(
										w.operator.reconcile("start", mandate({ subjectId: USERS.member })),
									)
								).code,
							).toBe("INVALID_OPTIONS");
							expect(() => w.operator.arm({ epoch: "e" } as never)).toThrow(
								RolebookConfigurationError,
							);
							await w.arm();
							expect(() =>
								w.operator.arm({ epoch: "e", layout: "l", count: "1", witness: "w" }),
							).toThrow(RolebookConfigurationError);
							const doc = await w.createDocument("d-armed");
							expect((await owner.authorize(read(doc))).allowed).toBe(true);
						},
						undefined,
						false,
					));
			});

			describe("Wave 2 R19: reconciliation (C16)", () => {
				test("remove: start blocks, step finds nothing to clean, finish retires", () =>
					world(async (w) => {
						const remove = mandate({ subjectId: USERS.member, ...enrolled(USERS.member) });
						expect(await w.operator.reconcile("start", remove)).toEqual({ status: "blocked" });
						expect(await w.operator.reconcile("step", remove)).toEqual({ status: "blocked" });
						expect(await w.operator.reconcile("finish", remove)).toEqual({ status: "retired" });
						expect((await w.admit(USERS.member)).status).toBe("no_active_organization");
					}));

				test("remove: start blocks, steps revoke the member's grant and invitation through the kit, finish retires", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-remove");
						const invited = await w.createDocument("d-remove-invite");
						const owner = await sharing(w, USERS.owner);
						expect((await owner.execute(grant(doc, USERS.member, "g-r"))).code).toBe("APPLIED");
						const issued = (await owner.execute({
							kind: "issueInvitation",
							resource: invited,
							recipient: { type: "subject", subject: { type: "user", id: USERS.member } },
							role: "viewer",
							expiresAt: later(),
							idempotencyKey: "i-r",
						})) as Outcome & { invitation?: { id: string } };
						expect(issued.code).toBe("APPLIED");
						const invitationId = issued.invitation?.id;
						expect(invitationId).toEqual(expect.any(String));
						const links = () =>
							w.query(`SELECT invitation_id, settlement FROM ${w.tables.rec}invitation`);
						expect(await links()).toEqual([{ invitation_id: invitationId, settlement: null }]);
						const member = await sharing(w, USERS.member);
						expect((await member.authorize(read(doc))).allowed).toBe(true);
						const remove = mandate({ subjectId: USERS.member, ...enrolled(USERS.member) });
						expect(await w.operator.reconcile("start", remove)).toEqual({ status: "blocked" });
						expect((await rejection(member.authorize(read(doc)))).code).toBe("EVIDENCE_MISSING");
						// One cleanup per step: the member's grant first, then the invitation addressed to it.
						const steps: unknown[] = [];
						let step = await w.operator.reconcile("step", remove);
						for (let i = 0; i < 4 && step.status === "progress"; i++) {
							steps.push(step);
							step = await w.operator.reconcile("step", remove);
						}
						expect(steps).toEqual([{ status: "progress" }, { status: "progress" }]);
						expect(step).toEqual({ status: "blocked" });
						// Both cleanups ran through the bound Sharing transaction and journaled once.
						expect(
							await w.query(
								`SELECT kind, actor, target FROM ${w.tables.rec}action WHERE kind IN ('revokeMember', 'revokeInvitation') ORDER BY kind`,
							),
						).toEqual([
							{ kind: "revokeInvitation", actor: USERS.owner, target: invitationId },
							{ kind: "revokeMember", actor: USERS.owner, target: USERS.member },
						]);
						// The invitation link settled at the revocation event.
						const [link] = (await links()) as [{ settlement: string | null }];
						expect(link.settlement).toEqual(expect.any(String));
						expect(
							await w.query(
								`SELECT 1 AS settled FROM ${w.tables.rec}action WHERE kind = 'revokeInvitation' AND event_id = ?`,
								[link.settlement],
							),
						).toEqual([{ settled: 1 }]);
						expect(await w.operator.reconcile("finish", remove)).toEqual({ status: "retired" });
						expect((await w.admit(USERS.member)).status).toBe("no_active_organization");
						expect((await owner.authorize(read(doc))).allowed).toBe(true);
						// A retired mandate is spent.
						expect(await w.operator.reconcile("start", remove)).toEqual({
							status: "already_applied",
						});
					}));

				test("replace: the next generation is rebound; the old admission fails closed", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-replace");
						const member = await sharing(w, USERS.member);
						const next =
							mode === "single"
								? { nextM: null, nextU: "inc-next" }
								: { nextM: "tenure-next", nextU: null };
						if (mode === "single") await w.writer.setIncarnation(USERS.member, "inc-next");
						else await w.writer.rejoin(USERS.member, TENANT, "tenure-next");
						const replace = mandate({
							subjectId: USERS.member,
							intent: "replace",
							// Replacing the account invalidates its sessions.
							sessionsInvalidated: mode === "single",
							...enrolled(USERS.member),
							...next,
						});
						expect(await w.operator.reconcile("start", replace)).toEqual({ status: "blocked" });
						expect(await w.operator.reconcile("finish", replace)).toEqual({ status: "rebound" });
						expect((await rejection(member.authorize(read(doc)))).code).toBe("EVIDENCE_MISSING");
						const again = await sharing(w, USERS.member);
						expect((await again.authorize(read(doc))).allowed).toBe(false);
						expect(await w.operator.reconcile("finish", replace)).toEqual({
							status: "already_applied",
						});
					}));

				test("rejoin: a retired subject returns at the next generation", () =>
					world(async (w) => {
						const remove = mandate({ subjectId: USERS.member, ...enrolled(USERS.member) });
						expect(await w.operator.reconcile("start", remove)).toEqual({ status: "blocked" });
						expect(await w.operator.reconcile("finish", remove)).toEqual({ status: "retired" });
						const next =
							mode === "single"
								? { nextM: null, nextU: "inc-back" }
								: { nextM: "tenure-back", nextU: null };
						if (mode === "single") await w.writer.setIncarnation(USERS.member, "inc-back");
						else await w.writer.rejoin(USERS.member, TENANT, "tenure-back");
						const rejoin = mandate({
							subjectId: USERS.member,
							operationId: "back",
							intent: "rejoin",
							sessionsInvalidated: mode === "single",
							...enrolled(USERS.member),
							...next,
						});
						expect(await w.operator.reconcile("start", rejoin)).toEqual({ status: "blocked" });
						expect(await w.operator.reconcile("finish", rejoin)).toEqual({ status: "rebound" });
						expect((await w.admit(USERS.member)).status).toBe("ready");
					}));

				test("a malformed phase or mandate is refused; operator work never nests in a frame", () =>
					world(async (w) => {
						const remove = mandate({ subjectId: USERS.member, ...enrolled(USERS.member) });
						expect((await rejection(w.operator.reconcile("later" as never, remove))).code).toBe(
							"INVALID_OPTIONS",
						);
						expect(await w.operator.reconcile("start", { ...remove, extra: 1 } as never)).toEqual({
							status: "refused",
							reason: "invalid_authority",
						});
						const admission = await w.admit(USERS.owner);
						if (admission.status !== "ready") throw new Error("not admitted");
						const nested = await rejection(
							runAdmitted(w.kit, admission.ticket, () => w.operator.reconcile("start", remove)),
						);
						expect(nested.code).toBe("INVALID_OPTIONS");
						const nestedAdmit = await rejection(
							runAdmitted(w.kit, admission.ticket, () =>
								w.operator.admitFirst({ tenantId: TENANT, subjectId: USERS.member }),
							),
						);
						expect(nestedAdmit.code).toBe("INVALID_OPTIONS");
					}));

				test("unapproved mutation hooks are refused by the bridge", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-hooks");
						const admission = await w.admit(USERS.owner);
						if (admission.status !== "ready") throw new Error("not admitted");
						const tenant = w.kit.sharing.forTenant({
							tenantId: TENANT,
							actor: { type: "user", id: USERS.owner },
						} as never);
						const port = mutationTransactionPort(tenant);
						if (port === undefined) throw new Error("no mutation port");
						const hooks = {
							deadline: { remainingMs: () => 5_000 },
							enter() {},
							beforeCommit() {},
						};
						const refused = await rejection(
							runAdmitted(w.kit, admission.ticket, () =>
								port.execute(grant(doc, USERS.member, "g-hooks") as never, hooks as never),
							),
						);
						expect(refused.code).toBe("UNSUPPORTED_ROUTE");
						expect(refused.message).toContain("mutationHooks");
					}));
			});

			describe("Wave 2 R19: first admission", () => {
				test("a new eligible subject is admitted at generation two, once", () =>
					world(async (w) => {
						await w.writer.addUser("u-new");
						if (mode === "membership-table") await w.writer.addMembership("u-new", TENANT, "t-new");
						expect((await w.admit("u-new")).status).toBe("no_active_organization");
						const request = { tenantId: TENANT, subjectId: "u-new" };
						expect(await w.operator.admitFirst(request)).toEqual({
							status: "admitted",
							generation: 2n,
						});
						expect(await w.operator.admitFirst(request)).toEqual({
							status: "already_admitted",
							generation: 2n,
						});
						expect((await w.admit("u-new")).status).toBe("ready");
						expect(await w.operator.admitFirst({ tenantId: TENANT, subjectId: "u-none" })).toEqual({
							status: "refused",
							reason: "not_found",
						});
					}));
			});

			describe("scope facts", () => {
				test("the scope seam is read per invocation, on the kit's tenant", async () => {
					const tenants: string[] = [];
					const facts: ScopeFacts = { restoreEpoch: "epoch-1", tenantCounter: "3" };
					await world(
						async (w) => {
							const doc = await w.createDocument("d-scope");
							const owner = await sharing(w, USERS.owner);
							await owner.authorize(read(doc));
						},
						{
							scopeFacts: () => async (_run, tenantId) => {
								tenants.push(tenantId);
								return facts;
							},
						},
					);
					expect(tenants.length).toBeGreaterThan(0);
					expect(new Set(tenants)).toEqual(new Set([TENANT]));
				});
			});

			describe("Better Auth models and database (Q3)", () => {
				test("the captured user model only", () =>
					world(async (w) => {
						const tables = resolveTables(w.dialect === "postgres" ? { schema: "auth" } : undefined);
						expect(() => assertAuthModels(w.kit, tables)).not.toThrow();
						const mismatch = (() => {
							try {
								assertAuthModels(
									w.kit,
									resolveTables({
										...(w.dialect === "postgres" ? { schema: "auth" } : {}),
										user: "people",
									}),
								);
							} catch (error) {
								return (error as { code?: string }).code;
							}
						})();
						expect(mismatch).toBe("IDENTITY_SCHEMA_MISMATCH");
					}));

				test("the built-in Kysely database the kit captured, without joins", () =>
					world(async (w) => {
						const code = (input: unknown, kit: unknown = w.kit) => {
							try {
								assertAuthDatabase(kit, input as never);
								return "accepted";
							} catch (error) {
								return (error as { code?: string }).code;
							}
						};
						const database = w.connection;
						expect(code({ database, adapterId: "kysely" })).toBe("accepted");
						expect(code({ database, adapterId: "kysely", joins: false })).toBe("accepted");
						expect(code({ database, adapterId: "kysely", joins: true })).toBe(
							"ADAPTER_UNSUPPORTED",
						);
						expect(code({ database, adapterId: "drizzle" })).toBe("ADAPTER_UNSUPPORTED");
						expect(code({ database: () => ({}), adapterId: "kysely" })).toBe("ADAPTER_UNSUPPORTED");
						expect(code({ database: {}, adapterId: "kysely" })).toBe("DATABASE_MISMATCH");
						expect(code(null)).toBe("INVALID_OPTIONS");
						expect(code({ database, adapterId: "kysely" }, {})).toBe("FOREIGN_KIT");
					}));
			});

			describe("operator and close (Q1)", () => {
				test("the operator is private, frozen and closes with the kit", () =>
					world(async (w) => {
						const operator = boundOperator(w.kit);
						expect(Object.isFrozen(operator)).toBe(true);
						expect(Object.keys(operator).sort()).toEqual([
							"activate",
							"admitFirst",
							"arm",
							"enroll",
							"lifecycle",
							"reconcile",
						]);
						expect(Object.keys(w.kit)).not.toContain("operator");
						expect(() => boundOperator({})).toThrow(RolebookConfigurationError);
						await w.kit.close();
						expect(() => boundOperator(w.kit)).toThrow(RolebookConfigurationError);
						expect(
							(await rejection(operator.admitFirst({ tenantId: TENANT, subjectId: "x" }))).code,
						).toBe("KIT_CLOSED");
						expect((await rejection(operator.enroll())).code).toBe("KIT_CLOSED");
					}));

				// Single mode never consults a resolver: its only await is the binding read.
				if (mode === "membership-table")
					test("a close during admission wins over the answer (KIT_CLOSED)", () =>
						world(async (w) => {
							const closing = await rejection(
								admit(
									w.kit,
									{ actor: USERS.owner },
									{
										kind: "active",
										resolveTenant: async () => {
											await w.kit.close();
											return TENANT;
										},
									},
								),
							);
							expect(closing.code).toBe("KIT_CLOSED");
						}));

				test("a missing enrollment is not admitted; an absent ledger propagates the driver error", () =>
					world(async (w) => {
						await w.query(`DELETE FROM ${w.tables.bindings} WHERE subject_id = ?`, [USERS.second]);
						expect((await w.admit(USERS.second)).status).toBe("no_active_organization");
						await w.query(`DROP TABLE ${w.tables.bindings}`);
						const absent = await rejection(w.admit(USERS.owner));
						expect(absent).not.toBeInstanceOf(RolebookConfigurationError);
					}));
			});

			describe("registries and close", () => {
				test("a bound kit is never an organization kit, and has no ORM runner", () =>
					world(async (w) => {
						expect(kitMode(w.kit)).toBe(mode);
						expect(tenancyOrmRunnerOf(w.kit)).toBeUndefined();
						expect(() => kitMode({})).toThrow(RolebookConfigurationError);
						expect(() => assertAuthModels(w.kit, {} as never)).toThrow(RolebookConfigurationError);
					}));

				test("readiness and rollback cover exactly the bound Sharing tables", () =>
					world(async (w) => {
						expect(await w.kit.ready()).toBe(true);
						const rollback = w.kit.migrations.rollback();
						expect(rollback.length).toBeGreaterThan(0);
						expect(w.kit.migrations.rollback({ dropAudit: true }).length).toBeGreaterThanOrEqual(
							rollback.length,
						);
						const [table] = (await w.query(
							dialect === "postgres"
								? "SELECT table_schema || '.' || table_name AS name FROM information_schema.tables WHERE table_name LIKE 'document!_%' ESCAPE '!' ORDER BY 1"
								: "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'document!_%' ESCAPE '!' ORDER BY 1",
						)) as { name: string }[];
						if (table === undefined) throw new Error("no Sharing table");
						await w.query(`DROP TABLE ${table.name}${dialect === "postgres" ? " CASCADE" : ""}`);
						expect(await w.kit.ready()).toBe(false);
						await w.kit.close();
						if (dialect === "sqlite") expect(await w.kit.ready()).toBe(false);
					}));

				test("a closed facade call returns a rejected promise (KIT_CLOSED), never a synchronous throw", () =>
					world(async (w) => {
						const doc = await w.createDocument("d-closed-facade");
						const member = await sharing(w, USERS.owner);
						await w.kit.close();
						let pending: Promise<unknown> | undefined;
						expect(() => {
							pending = member.authorize(read(doc));
						}).not.toThrow();
						expect(pending).toBeInstanceOf(Promise);
						expect((await rejection(pending as Promise<unknown>)).code).toBe("KIT_CLOSED");
					}));

				test("close refuses new admissions and work (KIT_CLOSED), and is idempotent", () =>
					world(async (w) => {
						const admission = await w.admit(USERS.owner);
						if (admission.status !== "ready") throw new Error("not admitted");
						await w.kit.close();
						await w.kit.close();
						expect((await rejection(w.admit(USERS.owner))).code).toBe("KIT_CLOSED");
						expect(() => tenantForAdmission(w.kit, admission.ticket)).toThrow(
							RolebookConfigurationError,
						);
					}));
			});
		},
	);
}
