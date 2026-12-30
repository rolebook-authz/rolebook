/**
 * The durable SQLite `ApprovalStore` (E6.2) under `@rolebook/guardrails` approvals: the store's
 * clock is read after `BEGIN IMMEDIATE` holds the lock, `pending` resolves exactly once, an
 * approved grant stays repeatable until `grantExpiresAt`, and every filter applies before `limit`.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import {
	type ApprovalRequest,
	type ApprovalStore,
	createApprovals,
	createGuardedAuthorizer,
	createGuardrails,
	defineGuardrails,
	GuardrailsError,
} from "@rolebook/guardrails";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import {
	applySqliteApprovalStoreMigrations,
	createSqliteApprovalStore,
	createSqliteApprovalStoreMigrations,
} from "../src/guardrails.js";

const alice = { type: "user", id: "alice" } as const;
const bob = { type: "user", id: "bob" } as const;
const carol = { type: "user", id: "carol" } as const;

const policy = definePolicy({
	version: "4.0.0",
	resources: { service: { actions: ["deploy"] } },
	roles: {
		deployer: { scope: "service", rules: [{ effect: "allow", permission: "service:deploy" }] },
	},
});
const guardrails = createGuardrails(
	defineGuardrails({
		format: "rolebook.guardrails/1",
		policies: [
			{
				id: "deploys",
				name: "Deploys need approval",
				status: "enforced",
				revision: 1,
				when: [{ field: "permission", operator: "isAnyOf", values: ["service:deploy"] }],
				effect: {
					type: "requireApproval",
					approvers: [bob],
					requestTtlSeconds: 900,
					grantTtlSeconds: 900,
				},
			},
		],
	}),
);
const resource = trustedResource({ type: "service", id: "api" }, []);
const bound = createGuardedAuthorizer(createAuthorizer(policy), guardrails).bind({
	subject: alice,
	assignments: [
		{
			subject: alice,
			role: "deployer",
			scope: { resource: { type: "service", id: "api" }, appliesTo: "self" as const },
		},
	],
});

async function withStore(
	run: (input: {
		readonly store: ApprovalStore;
		readonly query: (sql: string, values?: readonly (string | number | null)[]) => Promise<unknown>;
	}) => Promise<void>,
	maxConnections = 2,
) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-approvals-"));
	const filename = join(directory, "db.sqlite");
	const admin = new Database(filename);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000");
	admin.close();
	const executor = createBunSqliteQueryExecutor({ filename, maxConnections });
	try {
		await applySqliteApprovalStoreMigrations(executor, { tablePrefix: "app" });
		// Idempotent.
		await applySqliteApprovalStoreMigrations(executor, { tablePrefix: "app" });
		const store = createSqliteApprovalStore({ executor, tablePrefix: "app" });
		await run({ store, query: (sql, values) => executor.query(sql, values ?? []) });
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

/** The error a promise rejects with; a fulfilled promise fails the test. */
async function failure(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

function row(
	id: string,
	overrides: Partial<ApprovalRequest> & { readonly at: Date; readonly ttlMs?: number },
): ApprovalRequest {
	const { at, ttlMs, ...rest } = overrides;
	return {
		id,
		tenant: "acme",
		key: `key-${id}`,
		policyId: "deploys",
		terms: "terms",
		status: "pending",
		subject: alice,
		permission: "service:deploy",
		resource: { type: "service", id: "api" },
		ancestors: [],
		approvers: [bob],
		createdAt: at.toISOString(),
		expiresAt: new Date(at.getTime() + (ttlMs ?? 60_000)).toISOString(),
		grantTtlSeconds: 60,
		...rest,
	};
}

test("migrations reject unsafe prefixes and name one table", () => {
	expect(() => createSqliteApprovalStoreMigrations({ tablePrefix: "Bad-Prefix" })).toThrow(
		TypeError,
	);
	expect(createSqliteApprovalStoreMigrations().map((migration) => migration.name)).toEqual([
		"approval-store:rolebook_approval_request",
		"approval-store:rolebook_approval_request:tenant",
		"approval-store:rolebook_approval_request:key",
	]);
});

test("open reuses a live pending request and expires every stale one for its key", async () => {
	await withStore(async ({ store }) => {
		const now = await store.now();
		const first = await store.open(
			"k",
			(at) => row("a1", { at, key: "k" }),
			() => false,
		);
		expect(first.id).toBe("a1");
		expect(Math.abs(Date.parse(first.createdAt) - now.getTime())).toBeLessThan(5_000);
		const again = await store.open(
			"k",
			() => row("a2", { at: now, key: "k" }),
			() => true,
		);
		expect(again.id).toBe("a1");
		const replaced = await store.open(
			"k",
			(at) => row("a3", { at, key: "k" }),
			() => false,
		);
		expect(replaced.id).toBe("a3");
		expect((await store.get("a1"))?.status).toBe("expired");
		expect(await store.get("a2")).toBeUndefined();
		// A duplicate ID writes nothing, not even the expiry of the stale row.
		expect(
			String(
				await failure(
					store.open(
						"k",
						(at) => row("a3", { at, key: "k" }),
						() => false,
					),
				),
			),
		).toContain("already exists");
		expect((await store.get("a3"))?.status).toBe("pending");
		// A throwing create writes nothing.
		expect(
			String(
				await failure(
					store.open(
						"k",
						() => {
							throw new Error("refused");
						},
						() => false,
					),
				),
			),
		).toContain("refused");
		expect((await store.get("a3"))?.status).toBe("pending");
	});
});

test("database-shaped callback errors abort the batch once and keep their identity", async () => {
	await withStore(async ({ store }) => {
		const open = store.openMany;
		if (!open) throw new Error("Missing atomic approval store");
		const error = Object.assign(new Error("callback failure"), { code: "SQLITE_BUSY" });
		let calls = 0;
		const refuse = (): never => {
			calls++;
			throw error;
		};
		const request = (id: string) => ({
			key: `key-${id}`,
			create: (at: Date) => row(id, { at }),
			isLive: () => true,
		});
		const first = request("first");
		const existing = request("existing");
		expect(await failure(open([first, { ...existing, create: refuse }]))).toBe(error);
		expect(calls).toBe(1);
		expect(await store.get("first")).toBeUndefined();
		const [stored] = await open([existing]);
		expect(await failure(open([first, { ...existing, isLive: refuse }]))).toBe(error);
		expect(calls).toBe(2);
		expect(await store.get("first")).toBeUndefined();
		expect(await failure(store.update("existing", refuse))).toBe(error);
		expect(calls).toBe(3);
		expect(await store.get("existing")).toEqual(stored);
	});
});

test("matching approvals serialize opposite policy orders and roll back all writes on a conflict", async () => {
	await withStore(async ({ store }) => {
		const submit = (ids: string[]) => {
			const [policy] = guardrails.set.policies;
			if (!policy) throw new Error("expected a policy");
			const policies = ids.map((id) => ({ ...policy, id }));
			const active = createGuardrails({ format: "rolebook.guardrails/1", policies });
			const queue = createApprovals({ store, guardrails: active, tenant: "acme" });
			const decision = active.decide({
				decision: { allowed: true, code: "ALLOWED", reason: "", permission: "service:deploy" },
				subject: alice,
				resource,
			});
			const match = queue.requestMatching;
			if (!match) throw new Error("expected an atomic queue");
			return { queue, ask: (reason: string) => match({ decision, reason }) };
		};
		const first = submit(["legal", "finance"]);
		const second = submit(["finance", "legal"]);
		const results = await Promise.all([first.ask("A"), second.ask("B")]);
		expect(results.filter(Boolean)).toHaveLength(1);
		const pending = await first.queue.list();
		expect(pending.map(({ policyId }) => policyId).sort()).toEqual(["finance", "legal"]);
		const winner = pending[0]?.reason;
		if (!winner) throw new Error("expected a winning call");
		expect(pending.every((request) => request.reason === winner)).toBe(true);
		expect((await second.ask(winner))?.map(({ policyId }) => policyId)).toEqual([
			"finance",
			"legal",
		]);
		const legal = pending.find(({ policyId }) => policyId === "legal");
		if (!legal) throw new Error("expected a legal request");
		await first.queue.approve({ requestId: legal.id, actor: { subject: bob } });
		const before = await first.queue.list();
		// The legal insert happens before discovering the pending finance request.
		expect(await first.ask("C")).toBeUndefined();
		expect(await second.ask("D")).toBeUndefined();
		expect(await first.queue.list()).toEqual(before);
	});
});

test("list applies tenant, effective status, subject, policy and grant filters before limit", async () => {
	await withStore(async ({ store }) => {
		const now = await store.now();
		const at = now.getTime();
		await store.open(
			"k1",
			() => row("p1", { at: now, key: "k1" }),
			() => false,
		);
		await store.open(
			"k2",
			() => row("p2", { at: now, key: "k2", ttlMs: -1 }),
			() => false,
		);
		await store.open(
			"k3",
			() =>
				row("g1", {
					at: now,
					key: "k3",
					status: "approved",
					resolution: {
						by: bob,
						at: now.toISOString(),
						grantExpiresAt: new Date(at + 60_000).toISOString(),
					},
				}),
			() => false,
		);
		await store.open(
			"k4",
			() =>
				row("g2", {
					at: now,
					key: "k4",
					status: "approved",
					resolution: {
						by: bob,
						at: now.toISOString(),
						grantExpiresAt: new Date(at - 1).toISOString(),
					},
				}),
			() => false,
		);
		await store.open(
			"k5",
			() => row("o1", { at: now, key: "k5", tenant: "other", subject: carol }),
			() => false,
		);
		const iso = now.toISOString();
		const ids = async (query: Parameters<ApprovalStore["list"]>[0]) =>
			(await store.list(query)).map((entry) => entry.id);
		expect(await ids({ tenant: "acme", at: iso })).toEqual(["g2", "g1", "p2", "p1"]);
		expect(await ids({ tenant: "acme", at: iso, status: "pending" })).toEqual(["p1"]);
		expect(await ids({ tenant: "acme", at: iso, status: "expired" })).toEqual(["p2"]);
		expect(await ids({ tenant: "acme", at: "not a time", status: "pending" })).toEqual([]);
		expect(await ids({ tenant: "acme", at: "not a time", status: "expired" })).toEqual([
			"p2",
			"p1",
		]);
		expect(await ids({ tenant: "acme", at: iso, grantLiveAt: iso })).toEqual(["g1"]);
		expect(await ids({ tenant: "acme", at: iso, grantLiveAt: "never" })).toEqual([]);
		expect(await ids({ tenant: "acme", at: iso, status: "approved", limit: 1 })).toEqual(["g2"]);
		expect(await ids({ tenant: "acme", at: iso, limit: 0 })).toEqual([]);
		expect(await ids({ tenant: "acme", at: iso, policyId: "other" })).toEqual([]);
		expect(await ids({ tenant: "acme", at: iso, subject: carol })).toEqual([]);
		expect(await ids({ tenant: "other", at: iso, subject: carol })).toEqual(["o1"]);
		expect(await ids({ tenant: "acme", at: iso, status: "nope" as never })).toEqual([]);
		const listed = await store.list({ tenant: "acme", at: iso, status: "pending" });
		expect(Object.isFrozen(listed[0])).toBe(true);
	});
});

test("update reads the clock after the lock, writes nothing on a throw, and never moves a row", async () => {
	await withStore(async ({ store }) => {
		const before = (await store.now()).getTime();
		await store.open(
			"k",
			(at) => row("u1", { at, key: "k" }),
			() => false,
		);
		let seen = 0;
		const written = await store.update("u1", (current, now) => {
			seen = now.getTime();
			return { ...current, status: "cancelled" };
		});
		expect(written?.status).toBe("cancelled");
		expect(seen).toBeGreaterThanOrEqual(before);
		expect(await store.update("missing", (current) => current)).toBeUndefined();
		expect(
			String(
				await failure(
					store.update("u1", () => {
						throw new Error("nope");
					}),
				),
			),
		).toContain("nope");
		expect(
			String(await failure(store.update("u1", (current) => ({ ...current, tenant: "other" })))),
		).toContain("may not move");
		expect((await store.get("u1"))?.status).toBe("cancelled");
		expect((await store.get("u1"))?.tenant).toBe("acme");
	});
});

test("a corrupt stored document fails closed", async () => {
	await withStore(async ({ store, query }) => {
		await store.open(
			"k",
			(at) => row("c1", { at, key: "k" }),
			() => false,
		);
		await query("UPDATE app_approval_request SET document = ? WHERE id = ?", ['{"id":1}', "c1"]);
		expect(String(await failure(store.get("c1")))).toContain("unreadable");
	});
});

test("a row whose document drifted from its columns, or lacks resource.id or policyId, fails closed", async () => {
	await withStore(async ({ store, query }) => {
		for (const id of ["d1", "d2", "d3", "d4"])
			await store.open(
				`k-${id}`,
				(at) => row(id, { at, key: `k-${id}` }),
				() => false,
			);
		const rewrite = async (id: string, change: (document: Record<string, unknown>) => void) => {
			const document = JSON.parse(JSON.stringify((await store.get(id)) as object));
			change(document);
			await query("UPDATE app_approval_request SET document = ? WHERE id = ?", [
				JSON.stringify(document),
				id,
			]);
		};
		await rewrite("d1", (document) => {
			document.tenant = "other";
		});
		await rewrite("d2", (document) => {
			document.id = "d9";
		});
		await rewrite("d3", (document) => {
			document.resource = { type: "service" };
		});
		await rewrite("d4", (document) => {
			delete document.policyId;
		});
		for (const [id, message] of [
			["d1", "does not match"],
			["d2", "does not match"],
			["d3", "unreadable"],
			["d4", "unreadable"],
		] as const) {
			expect(String(await failure(store.get(id)))).toContain(message);
			expect(String(await failure(store.update(id, (current) => current)))).toContain(message);
		}
		expect(
			await failure(store.list({ tenant: "acme", at: new Date().toISOString() })),
		).toBeInstanceOf(TypeError);
		// A drifted key is refused where the key finds it, too.
		await query("UPDATE app_approval_request SET request_key = ? WHERE id = ?", ["k-moved", "d1"]);
		expect(
			String(
				await failure(
					store.open(
						"k-moved",
						(at) => row("d5", { at, key: "k-moved" }),
						() => false,
					),
				),
			),
		).toContain("does not match");
	});
});

test("an update that writes no row answers nothing and keeps the row", async () => {
	await withStore(async ({ store, query }) => {
		await store.open(
			"k",
			(at) => row("z1", { at, key: "k" }),
			() => false,
		);
		// A trigger that skips the write: the locked row must be the one written, or nothing is.
		await query(
			"CREATE TRIGGER skip_update BEFORE UPDATE ON app_approval_request BEGIN SELECT RAISE(IGNORE); END",
		);
		expect(
			String(await failure(store.update("z1", (current) => ({ ...current, status: "cancelled" })))),
		).toContain("not updated");
		expect(
			String(
				await failure(
					store.open(
						"k",
						(at) => row("z2", { at, key: "k" }),
						() => false,
					),
				),
			),
		).toContain("not updated");
		expect((await store.get("z1"))?.status).toBe("pending");
	});
});

test("a connection-local TEMP table of the same name never shadows the store's table", async () => {
	await withStore(async ({ store, query }) => {
		await store.open(
			"k",
			(at) => row("t1", { at, key: "k" }),
			() => false,
		);
		const forged = { ...((await store.get("t1")) as ApprovalRequest), status: "approved" };
		await query(
			"CREATE TEMP TABLE app_approval_request AS SELECT * FROM main.app_approval_request",
		);
		await query("UPDATE temp.app_approval_request SET status = 'approved', document = ?", [
			JSON.stringify(forged),
		]);
		expect((await store.get("t1"))?.status).toBe("pending");
		expect(
			await store.list({ tenant: "acme", at: new Date().toISOString(), status: "approved" }),
		).toEqual([]);
		expect(
			(await store.update("t1", (current) => ({ ...current, status: "cancelled" })))?.status,
		).toBe("cancelled");
		expect((await store.get("t1"))?.status).toBe("cancelled");
	}, 1);
});

test("guardrails approvals: one resolution of pending, repeatable grants, and late approval expires", async () => {
	await withStore(async ({ store, query }) => {
		let next = 0;
		const approvals = createApprovals({
			store,
			guardrails,
			tenant: "acme",
			ids: () => `apr_${++next}`,
		});
		const decision = bound.check({ permission: "service:deploy", resource });
		expect(decision.code).toBe("APPROVAL_REQUIRED");
		const [request] = await approvals.request({ decision });
		if (!request) throw new Error("no request");
		// The same operation reuses the open request.
		expect((await approvals.request({ decision }))[0]?.id).toBe(request.id);

		// Concurrent answers: exactly one resolves the pending request.
		const outcomes = await Promise.allSettled([
			approvals.approve({ requestId: request.id, actor: { subject: bob } }),
			approvals.reject({ requestId: request.id, actor: { subject: bob } }),
			approvals.approve({ requestId: request.id, actor: { subject: bob } }),
		]);
		expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBe(1);
		for (const outcome of outcomes)
			if (outcome.status === "rejected")
				expect((outcome.reason as GuardrailsError).code).toBe("APPROVAL_NOT_PENDING");
		const resolved = await approvals.get(request.id);
		if (resolved?.status === "approved") {
			// Never consumed: the grant reads again and again until it expires.
			for (let index = 0; index < 3; index += 1) {
				const grants = await approvals.grantsFor(alice);
				expect(grants.map((grant) => grant.requestId)).toEqual([request.id]);
				const allowed = bound.check({ permission: "service:deploy", resource }, { grants });
				expect(allowed.code).toBe("APPROVED");
			}
			// Past grantExpiresAt the grant is gone.
			const expired = new Date(Date.now() - 1_000).toISOString();
			const stored = await store.get(request.id);
			if (!stored?.resolution) throw new Error("no resolution");
			await query(
				"UPDATE app_approval_request SET grant_expires_at_ms = ?, document = ? WHERE id = ?",
				[
					Date.parse(expired),
					JSON.stringify({
						...stored,
						resolution: { ...stored.resolution, grantExpiresAt: expired },
					}),
					request.id,
				],
			);
			expect(await approvals.grantsFor(alice)).toEqual([]);
		} else expect(resolved?.status).toBe("rejected");

		// A pending request whose deadline passes before the answer acts is refused as expired.
		const later = bound.check({ permission: "service:deploy", resource });
		const [fresh] = await approvals.request({ decision: later });
		if (!fresh) throw new Error("no fresh request");
		const soon = new Date((await store.now()).getTime() + 150).toISOString();
		await query("UPDATE app_approval_request SET expires_at_ms = ?, document = ? WHERE id = ?", [
			Date.parse(soon),
			JSON.stringify({ ...fresh, expiresAt: soon }),
			fresh.id,
		]);
		await Bun.sleep(300);
		const late = await approvals
			.approve({ requestId: fresh.id, actor: { subject: bob } })
			.catch((error: unknown) => error);
		expect(late).toBeInstanceOf(GuardrailsError);
		expect((late as GuardrailsError).code).toBe("APPROVAL_EXPIRED");
		expect((await approvals.get(fresh.id))?.status).toBe("expired");
	});
});
