/**
 * The kit identity's strict-page resolver, without
 * a database: the page answer reads only the page transaction, its revision covers the recorded
 * reads AND the resolved principal (so a mapped-assignment change is a new revision), it is
 * deterministic, an ineligible actor has none, and unsupported evidence fails closed.
 */
import { describe, expect, test } from "bun:test";
import { type QueryExecutor } from "../src/directory.js";
import { createKitIdentity } from "../src/identity.js";
import { resolveTables } from "../src/tables.js";

const tables = resolveTables(undefined);
const TENANT = "acme";
const ALICE = { type: "user", id: "alice" } as const;

type Row = Record<string, unknown>;

/** A page transaction answering Better Auth's member and user lookups from `rows`. */
function pageExecutor(rows: { member: Row[]; user: Row[] }) {
	const reads: string[] = [];
	const executor: QueryExecutor = {
		async query(sql) {
			reads.push(sql);
			if (sql.includes('FROM "member"')) return { rows: rows.member } as never;
			if (sql.includes('FROM "user"')) return { rows: rows.user } as never;
			throw new Error(`unexpected read ${sql}`);
		},
	};
	return { executor, reads };
}

/** The kit executor: any read through it during a page is a fallback, and fails the test. */
function forbiddenKitExecutor() {
	const calls: string[] = [];
	const executor: QueryExecutor = {
		async query(sql) {
			calls.push(sql);
			throw new Error("the kit executor was used by a page");
		},
	};
	return { executor, calls };
}

const member = (role: string): Row => ({
	id: "m1",
	organization_id: TENANT,
	user_id: ALICE.id,
	role,
});
const user: Row = { id: ALICE.id, email: "alice@example.test", email_verified: 1, name: "Alice" };

type Mapper = Parameters<typeof createKitIdentity>[0]["mapWorkspaceAssignments"];

async function resolve(rows: { member: Row[]; user: Row[] }, mapper?: Mapper) {
	const kit = forbiddenKitExecutor();
	const identity = createKitIdentity({
		executor: kit.executor,
		tables,
		dialect: "sqlite",
		...(mapper === undefined ? {} : { mapWorkspaceAssignments: mapper }),
	});
	const page = pageExecutor(rows);
	const answer = await identity.resolver.resolveQueryPrincipalInTransaction({
		executor: page.executor,
		tenantId: TENANT,
		subject: ALICE,
		evaluatedAt: "2026-11-14T09:00:00.000Z",
	});
	return { answer, pageReads: page.reads, kitCalls: kit.calls };
}

const revision = (answer: Awaited<ReturnType<typeof resolve>>["answer"]) =>
	answer.revisions.find((item) => item.domain === "identityProjection")?.revision;

const workspaceRole =
	(role: string): NonNullable<Mapper> =>
	({ tenantId, subject }) => [
		{ role, subject, scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" } },
	];

describe("strict page identity", () => {
	test("reads only the page transaction and answers a complete local projection", async () => {
		const { answer, pageReads, kitCalls } = await resolve({
			member: [member("member")],
			user: [user],
		});
		expect(kitCalls).toEqual([]);
		expect(pageReads.length).toBe(2);
		expect(answer.authority).toBe("complete-local-projection");
		expect(answer.expiryDependencies).toEqual([]);
		expect(answer.principal.eligible).toBe(true);
		expect(revision(answer)).toMatch(/^[0-9a-f]{64}$/);
	});

	test("the revision is deterministic and covers rows and the resolved principal", async () => {
		const base = revision((await resolve({ member: [member("member")], user: [user] })).answer);
		expect(revision((await resolve({ member: [member("member")], user: [user] })).answer)).toBe(
			base,
		);
		// A principal-relevant row change.
		expect(revision((await resolve({ member: [member("admin")], user: [user] })).answer)).not.toBe(
			base,
		);
		expect(
			revision(
				(await resolve({ member: [member("member")], user: [{ ...user, email_verified: 0 }] }))
					.answer,
			),
		).not.toBe(base);
		// The same rows, a different mapped assignment: a different revision.
		const editor = revision(
			(await resolve({ member: [member("member")], user: [user] }, workspaceRole("editor"))).answer,
		);
		const viewer = revision(
			(await resolve({ member: [member("member")], user: [user] }, workspaceRole("viewer"))).answer,
		);
		expect(editor).not.toBe(viewer);
		expect(editor).not.toBe(base);
	});

	test("an ineligible actor carries no revision", async () => {
		const { answer, kitCalls } = await resolve({ member: [], user: [user] });
		expect(answer.principal.eligible).toBe(false);
		expect(answer.revisions).toEqual([]);
		expect(kitCalls).toEqual([]);
	});

	test("unsupported evidence fails closed with a TypeError, never a revision", async () => {
		const accessor = member("member");
		Object.defineProperty(accessor, "extra", { enumerable: true, get: () => "changes" });
		class Row {
			readonly id = "m1";
		}
		for (const rows of [
			{ member: [accessor], user: [user] },
			{ member: [{ ...member("member"), extra: () => 1 }], user: [user] },
			{ member: [{ ...member("member"), extra: new Row() }], user: [user] },
			{ member: [{ ...member("member"), extra: Number.NaN }], user: [user] },
		]) {
			let failure: unknown;
			try {
				await resolve(rows);
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(TypeError);
		}
	});
});
