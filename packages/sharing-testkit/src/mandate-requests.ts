/**
 * `@rolebook/sharing-testkit/mandate-requests`: the behavior every `MandateRequestStore` must have.
 * The first-party memory, PostgreSQL and SQLite stores run these cases; a custom store can too.
 */
import { isDeepStrictEqual } from "node:util";
import type {
	MandateRequestPageQuery,
	MandateRequestRow,
	MandateRequestSession,
	MandateRequestStore,
} from "@rolebook/sharing/mandate-requests";
import { equal, truthy } from "./support.js";

export interface MandateRequestStoreFixture<Tx> {
	readonly store: MandateRequestStore<Tx>;
	/** Runs `work` in one authority transaction, with the retries the application uses. */
	transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
	cleanup?(): Promise<void>;
}

export interface MandateRequestStoreContractFactory<Tx> {
	/** An empty request table. Every case calls this once. */
	create(): Promise<MandateRequestStoreFixture<Tx>>;
}

export interface MandateRequestStoreContractCase {
	readonly name: string;
	run(): Promise<void>;
}

const NOW = 1_800_000_000_000;
const row = (over: Partial<MandateRequestRow> = {}): MandateRequestRow => ({
	tenantId: "tenant_a",
	requestId: "request_1",
	audience: "documents-api",
	restoreEpoch: "epoch_1",
	resourceType: "document",
	originRunId: "run_1",
	ownerType: "user",
	ownerId: "owner",
	agentType: "agent",
	agentId: "writer",
	idempotencyKey: "key_1",
	proposal: '{"title":"\u00e9 \' \\" ?"}',
	proposalDigest: `sha256:${"a".repeat(64)}`,
	anchorIncarnation: "incarnation_1",
	state: "pending",
	grantId: null,
	createdAt: NOW,
	expiresAt: NOW + 60_000,
	decidedAt: null,
	...over,
});
const runScope = { tenantId: "tenant_a", audience: "documents-api", originRunId: "run_1" } as const;
const page = (over: Partial<MandateRequestPageQuery> = {}): MandateRequestPageQuery => ({
	tenantId: "tenant_a",
	audience: "documents-api",
	restoreEpoch: "epoch_1",
	resourceType: "document",
	owner: { type: "user", id: "owner" },
	now: NOW,
	after: "",
	take: 10,
	...over,
});
const change = (
	state: "issued" | "rejected" | "cancelled",
	over: { readonly tenantId?: string; readonly requestId?: string } = {},
) => ({
	tenantId: "tenant_a",
	requestId: "request_1",
	state,
	grantId: state === "issued" ? "grant_1" : null,
	decidedAt: NOW + 1,
	...over,
});

function same(actual: unknown, expected: unknown, message: string): void {
	if (!isDeepStrictEqual(actual, expected))
		throw new Error(
			`${message}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
		);
}

type Use = <T>(work: (requests: MandateRequestSession) => Promise<T>) => Promise<T>;

const cases: readonly { readonly name: string; check(use: Use): Promise<void> }[] = [
	{
		name: "returns a stored request exactly as it was inserted",
		async check(use) {
			const full = row();
			const unresolved = row({
				requestId: "request_2",
				idempotencyKey: "key_2",
				anchorIncarnation: null,
			});
			equal(await use((s) => s.insert(full)), true, "first insert");
			equal(await use((s) => s.insert(unresolved)), true, "second insert");
			same(await use((s) => s.read("tenant_a", "request_1")), full, "read");
			same(await use((s) => s.lock("tenant_a", "request_1")), full, "lock");
			same(await use((s) => s.findByKey(runScope, "key_1")), full, "find by key");
			same(
				await use((s) => s.read("tenant_a", "request_2")),
				unresolved,
				"read a null incarnation",
			);
			equal(await use((s) => s.read("tenant_a", "request_3")), undefined, "read a missing request");
			equal(await use((s) => s.findByKey(runScope, "key_3")), undefined, "find a missing key");
		},
	},
	{
		name: "keeps every read and write inside one tenant",
		async check(use) {
			const other = row({ tenantId: "tenant_b", proposal: "{}" });
			equal(await use((s) => s.insert(row())), true, "insert in tenant_a");
			equal(await use((s) => s.read("tenant_b", "request_1")), undefined, "foreign read");
			equal(await use((s) => s.lock("tenant_b", "request_1")), undefined, "foreign lock");
			const foreign = { ...runScope, tenantId: "tenant_b" };
			equal(await use((s) => s.findByKey(foreign, "key_1")), undefined, "foreign key");
			equal(await use((s) => s.countPending(foreign, NOW)), 0, "foreign count");
			same(await use((s) => s.listPending(page({ tenantId: "tenant_b" }))), [], "foreign list");
			equal(
				await use((s) => s.settle(change("rejected", { tenantId: "tenant_b" }))),
				false,
				"foreign settle",
			);
			equal(await use((s) => s.insert(other)), true, "the same IDs in tenant_b");
			equal(
				await use((s) => s.settle(change("rejected", { tenantId: "tenant_b" }))),
				true,
				"settle in tenant_b",
			);
			same(await use((s) => s.read("tenant_a", "request_1")), row(), "tenant_a is unchanged");
		},
	},
	{
		name: "refuses a taken request ID and a taken key of the same run",
		async check(use) {
			equal(await use((s) => s.insert(row())), true, "insert");
			equal(
				await use((s) => s.insert(row({ requestId: "request_2", proposal: "{}" }))),
				false,
				"the run's key again",
			);
			equal(
				await use((s) => s.insert(row({ idempotencyKey: "key_2", proposal: "{}" }))),
				false,
				"the request ID again",
			);
			same(await use((s) => s.read("tenant_a", "request_1")), row(), "the first row is unchanged");
			for (const [requestId, over] of [
				["request_3", { originRunId: "run_2" }],
				["request_4", { audience: "other-api" }],
			] as const)
				equal(await use((s) => s.insert(row({ requestId, ...over }))), true, "another run's key");
		},
	},
	{
		name: "settles a pending request once and never again",
		async check(use) {
			for (const [index, state] of (["issued", "rejected", "cancelled"] as const).entries()) {
				const requestId = `request_${index}`;
				const pending = row({ requestId, idempotencyKey: `key_${index}` });
				await use((s) => s.insert(pending));
				const settled = change(state, { requestId });
				equal(await use((s) => s.settle(settled)), true, `settle as ${state}`);
				for (const again of ["issued", "rejected", "cancelled"] as const)
					equal(
						await use((s) => s.settle(change(again, { requestId }))),
						false,
						`settle ${state} as ${again}`,
					);
				const { grantId, decidedAt } = settled;
				same(
					await use((s) => s.read("tenant_a", requestId)),
					{ ...pending, state, grantId, decidedAt },
					`the ${state} request`,
				);
			}
			equal(
				await use((s) => s.settle(change("rejected", { requestId: "missing" }))),
				false,
				"settle a missing request",
			);
		},
	},
	{
		name: "counts only the pending, unexpired requests of one run",
		async check(use) {
			const rows = [
				row(),
				row({ requestId: "request_2", idempotencyKey: "key_2" }),
				row({ requestId: "request_3", idempotencyKey: "key_3", expiresAt: NOW + 5 }),
				row({ requestId: "request_4", originRunId: "run_2" }),
				row({ requestId: "request_5", audience: "other-api" }),
			];
			for (const item of rows) await use((s) => s.insert(item));
			await use((s) => s.settle(change("cancelled", { requestId: "request_2" })));
			equal(await use((s) => s.countPending(runScope, NOW + 4)), 2, "before the expiry");
			equal(await use((s) => s.countPending(runScope, NOW + 5)), 1, "at the expiry");
		},
	},
	{
		name: "lists one owner's pending requests in pages ordered by request ID",
		async check(use) {
			const listed = ["request_b", "request_a", "request_c"];
			const hidden: Partial<MandateRequestRow>[] = [
				{ ownerId: "other" },
				{ ownerType: "service" },
				{ audience: "other-api" },
				{ restoreEpoch: "epoch_0" },
				{ resourceType: "folder" },
				{ expiresAt: NOW + 5 },
			];
			for (const requestId of listed)
				await use((s) => s.insert(row({ requestId, idempotencyKey: requestId })));
			for (const [index, over] of hidden.entries())
				await use((s) =>
					s.insert(
						row({ requestId: `hidden_${index}`, idempotencyKey: `hidden_${index}`, ...over }),
					),
				);
			await use((s) => s.insert(row({ requestId: "hidden_x", idempotencyKey: "hidden_x" })));
			await use((s) => s.settle(change("rejected", { requestId: "hidden_x" })));
			const ids = async (over: Partial<MandateRequestPageQuery> = {}) =>
				(await use((s) => s.listPending(page({ now: NOW + 5, ...over })))).map(
					(item) => item.requestId,
				);
			same(await ids(), ["request_a", "request_b", "request_c"], "the whole list");
			same(await ids({ take: 2 }), ["request_a", "request_b"], "the first page");
			same(await ids({ take: 2, after: "request_b" }), ["request_c"], "the second page");
			same(await ids({ after: "request_c" }), [], "after the last request");
		},
	},
];

/** The cases to run against one store, each on fresh storage. */
export function mandateRequestStoreContract<Tx>(
	factory: MandateRequestStoreContractFactory<Tx>,
): readonly MandateRequestStoreContractCase[] {
	const withFixture =
		(check: (fixture: MandateRequestStoreFixture<Tx>, use: Use) => Promise<void>) => async () => {
			const fixture = await factory.create();
			try {
				await check(fixture, (work) =>
					fixture.transaction(async (tx) => work(await fixture.store.session(tx))),
				);
			} finally {
				await fixture.cleanup?.();
			}
		};
	/** Two transactions decide one request at the same time, each locking it before settling it. */
	const race = (first: "issued" | "rejected", second: "issued" | "rejected" | "cancelled") =>
		withFixture(async (_fixture, use) => {
			await use((s) => s.insert(row()));
			const decide = (state: "issued" | "rejected" | "cancelled", grantId: string) =>
				use(async (s) => {
					const locked = await s.lock("tenant_a", "request_1");
					if (locked?.state !== "pending") return false;
					return s.settle({ ...change(state), grantId: state === "issued" ? grantId : null });
				});
			const [one, two] = await Promise.all([decide(first, "grant_1"), decide(second, "grant_2")]);
			equal(Number(one) + Number(two), 1, "transactions that decided");
			const stored = await use((s) => s.read("tenant_a", "request_1"));
			const state = one ? first : second;
			equal(stored?.state, state, "the stored decision");
			equal(
				stored?.grantId,
				state === "issued" ? (one ? "grant_1" : "grant_2") : null,
				"the stored grant",
			);
		});
	return Object.freeze(
		[
			...cases.map(({ name, check }) => ({
				name,
				run: withFixture((_fixture, use) => check(use)),
			})),
			{
				name: "discards every change of a transaction that fails",
				run: withFixture(async ({ store, transaction }, use) => {
					await use((s) => s.insert(row()));
					const failure = new Error("abort");
					let thrown: unknown;
					try {
						await transaction(async (tx) => {
							const requests = await store.session(tx);
							truthy(await requests.settle(change("issued")), "settle before the failure");
							truthy(
								await requests.insert(row({ requestId: "request_2", idempotencyKey: "key_2" })),
								"insert before the failure",
							);
							throw failure;
						});
					} catch (error) {
						thrown = error;
					}
					equal(thrown, failure, "the transaction's error");
					same(await use((s) => s.read("tenant_a", "request_1")), row(), "the settled request");
					equal(await use((s) => s.read("tenant_a", "request_2")), undefined, "the new request");
				}),
			},
			{ name: "lets one of two concurrent approvals win", run: race("issued", "issued") },
			{
				name: "lets one of a concurrent approval and rejection win",
				run: race("issued", "rejected"),
			},
			{
				name: "lets one of a concurrent approval and cancellation win",
				run: race("issued", "cancelled"),
			},
			{
				name: "stores a concurrently repeated submission once",
				run: withFixture(async (_fixture, use) => {
					const submit = (requestId: string) =>
						use(async (s) => {
							const known = await s.findByKey(runScope, "key_1");
							if (known) return known.requestId;
							if (await s.insert(row({ requestId }))) return requestId;
							// Taken by the other submission: its row is visible, or a new snapshot has it.
							const winner = await s.findByKey(runScope, "key_1");
							if (winner) return winner.requestId;
							throw Object.assign(new Error("Concurrent submission outside this snapshot"), {
								code: "40001",
							});
						});
					const [one, two] = await Promise.all([submit("request_1"), submit("request_2")]);
					equal(one, two, "the request both submissions name");
					equal(await use((s) => s.countPending(runScope, NOW)), 1, "stored requests");
				}),
			},
		].map((item) => Object.freeze(item)),
	);
}
