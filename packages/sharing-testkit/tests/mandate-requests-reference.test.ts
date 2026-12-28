import { describe, expect, test } from "bun:test";
import { createMemoryDelegationGrantStore, type DelegationGrantSession } from "@rolebook/sharing";
import {
	createMemoryMandateRequestStore,
	type MandateRequestStore,
} from "@rolebook/sharing/mandate-requests";
import { mandateRequestStoreContract } from "../src/mandate-requests.js";

type Store = MandateRequestStore<DelegationGrantSession>;
const contract = (wrap: (store: Store) => Store = (store) => store) =>
	mandateRequestStoreContract<DelegationGrantSession>({
		async create() {
			const grants = createMemoryDelegationGrantStore();
			return {
				store: wrap(createMemoryMandateRequestStore()),
				transaction: (work) => grants.transaction(work),
			};
		},
	});

describe("memory mandate request store", () => {
	for (const item of contract()) test(item.name, () => item.run());

	test("refuses a session outside an open transaction of the memory grant store", async () => {
		const store = createMemoryMandateRequestStore();
		let kept: DelegationGrantSession | undefined;
		await createMemoryDelegationGrantStore().transaction(async (tx) => {
			kept = tx;
		});
		await expect(store.session(kept as DelegationGrantSession)).rejects.toThrow(TypeError);
	});
});

test("the contract is an immutable, named list", () => {
	const cases = contract();
	expect(Object.isFrozen(cases)).toBe(true);
	expect(cases).toHaveLength(11);
	expect(new Set(cases.map((item) => item.name)).size).toBe(cases.length);
});

test("the contract fails a store that breaks one of its rules", async () => {
	const broken: Record<string, (store: Store) => Store> = {
		"keeps every read and write inside one tenant": (store) => ({
			session: async (tx) => {
				const requests = await store.session(tx);
				return { ...requests, read: (_tenant, id) => requests.read("tenant_a", id) };
			},
		}),
		"settles a pending request once and never again": (store) => ({
			session: async (tx) => ({ ...(await store.session(tx)), settle: async () => true }),
		}),
		"counts only the pending, unexpired requests of one run": (store) => ({
			session: async (tx) => {
				const requests = await store.session(tx);
				return { ...requests, countPending: (scope) => requests.countPending(scope, 0) };
			},
		}),
		"lists one owner's pending requests in pages ordered by request ID": (store) => ({
			session: async (tx) => {
				const requests = await store.session(tx);
				return {
					...requests,
					listPending: async (query) => [...(await requests.listPending(query))].reverse(),
				};
			},
		}),
	};
	for (const [name, wrap] of Object.entries(broken)) {
		const item = contract(wrap).find((candidate) => candidate.name === name);
		if (!item) throw new Error(`No case "${name}"`);
		await expect(item.run()).rejects.toThrow();
	}
});
