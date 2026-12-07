/**
 * Test-only observation of strict listing pages (ROLEBOOK-33). Since listings read through the
 * adapter's `runConsistentPage` session, wrapping an adapter's own `listCandidates` or
 * `readAccessBatch` no longer intercepts a page; these helpers wrap the session instead, so a test
 * can count page reads, pause a page between reads, and assert that every barrier really ran.
 */
import type { ResourceRef } from "@rolebook/core";
import type {
	ConsistentPage,
	ConsistentPageInput,
	SharingAdapter,
	TenantIdentityAdapter,
	TenantPrincipal,
} from "../src/index.js";

export interface PageReadHooks {
	/** Called when a page session opened, before the listing reads anything from it. */
	readonly onPage?: (page: ConsistentPage, input: ConsistentPageInput) => void | Promise<void>;
	readonly afterListCandidates?: (info: {
		readonly call: number;
		readonly input: Parameters<SharingAdapter["listCandidates"]>[0];
		readonly page: Awaited<ReturnType<SharingAdapter["listCandidates"]>>;
	}) => void | Promise<void>;
	readonly afterReadAccessBatch?: (info: {
		readonly call: number;
		readonly input: Parameters<SharingAdapter["readAccessBatch"]>[0];
		readonly snapshots: Awaited<ReturnType<SharingAdapter["readAccessBatch"]>>;
	}) => void | Promise<void>;
	/** Rewrite a hydrated batch before the listing sees it (for corruption tests). */
	readonly mapBatch?: (
		snapshots: Awaited<ReturnType<SharingAdapter["readAccessBatch"]>>,
	) => Awaited<ReturnType<SharingAdapter["readAccessBatch"]>>;
	/** Rewrite a candidate page before the listing sees it (for corruption tests). */
	readonly mapCandidates?: (
		page: Awaited<ReturnType<SharingAdapter["listCandidates"]>>,
	) => Awaited<ReturnType<SharingAdapter["listCandidates"]>>;
}

export interface PageCounters {
	pages: number;
	candidates: number;
	batches: number;
	readonly hints: Array<Parameters<SharingAdapter["listCandidates"]>[0]>;
}

/** The adapter with its strict page sessions observed; every other member is the adapter's. */
export function withPageHooks<TAdapter extends SharingAdapter>(
	adapter: TAdapter,
	hooks: PageReadHooks = {},
	counters: PageCounters = { pages: 0, candidates: 0, batches: 0, hints: [] },
): TAdapter & { readonly counters: PageCounters } {
	const run = adapter.runConsistentPage;
	if (!run) throw new TypeError("adapter has no runConsistentPage");
	return {
		...adapter,
		counters,
		runConsistentPage<T>(
			input: ConsistentPageInput,
			operation: (page: ConsistentPage) => Promise<T>,
		): Promise<T> {
			return run.call<
				TAdapter,
				[ConsistentPageInput, (page: ConsistentPage) => Promise<T>],
				Promise<T>
			>(adapter, input, async (page) => {
				counters.pages += 1;
				let candidates = 0;
				let batches = 0;
				await hooks.onPage?.(page, input);
				return operation(
					Object.freeze({
						evaluatedAt: page.evaluatedAt,
						principal: page.principal,
						...(page.policyState === undefined ? {} : { policyState: page.policyState }),
						async listCandidates(request) {
							counters.candidates += 1;
							counters.hints.push(request);
							const answer = await page.listCandidates(request);
							candidates += 1;
							await hooks.afterListCandidates?.({ call: candidates, input: request, page: answer });
							return hooks.mapCandidates ? hooks.mapCandidates(answer) : answer;
						},
						async readAccessBatch(request) {
							counters.batches += 1;
							const snapshots = await page.readAccessBatch(request);
							batches += 1;
							await hooks.afterReadAccessBatch?.({ call: batches, input: request, snapshots });
							return hooks.mapBatch ? hooks.mapBatch(snapshots) : snapshots;
						},
					} satisfies ConsistentPage),
				);
			});
		},
	} as TAdapter & { readonly counters: PageCounters };
}

/**
 * An identity adapter over a synchronous in-process resolver, as a memory test identity: the same
 * principal answers `resolvePrincipal` and the memory adapter's same-turn `capturePagePrincipal`.
 */
export function inProcessIdentity(
	resolve: (input: {
		readonly tenantId: string;
		readonly subject: { type: string; id: string };
	}) => TenantPrincipal,
	options: {
		readonly matchesInvitationRecipient?: TenantIdentityAdapter["matchesInvitationRecipient"];
		readonly onCapture?: () => void;
		readonly onResolve?: () => void;
	} = {},
): TenantIdentityAdapter {
	return {
		async resolvePrincipal(input) {
			options.onResolve?.();
			return resolve(input);
		},
		capturePagePrincipal(input) {
			options.onCapture?.();
			return { principal: resolve(input), expiryDependencies: [] };
		},
		matchesInvitationRecipient: options.matchesInvitationRecipient ?? (async () => false),
	};
}

type ListCandidates = SharingAdapter["listCandidates"];
type ReadAccessBatch = SharingAdapter["readAccessBatch"];

/**
 * The adapter, with its strict page reads routed through `overrides`: each override receives the
 * request and the page session's own read (`read`), so a test can observe, delay or rewrite what
 * the listing sees while every read still comes from the one snapshot.
 */
export function withPageReads<TAdapter extends SharingAdapter>(
	adapter: TAdapter,
	overrides: {
		readonly listCandidates?: (
			input: Parameters<ListCandidates>[0],
			read: ListCandidates,
		) => ReturnType<ListCandidates>;
		readonly readAccessBatch?: (
			input: Parameters<ReadAccessBatch>[0],
			read: ReadAccessBatch,
		) => ReturnType<ReadAccessBatch>;
	},
): TAdapter {
	const run = adapter.runConsistentPage;
	if (!run) throw new TypeError("adapter has no runConsistentPage");
	return {
		...adapter,
		runConsistentPage<T>(
			input: ConsistentPageInput,
			operation: (page: ConsistentPage) => Promise<T>,
		): Promise<T> {
			return run.call<
				TAdapter,
				[ConsistentPageInput, (page: ConsistentPage) => Promise<T>],
				Promise<T>
			>(adapter, input, (page) =>
				operation(
					Object.freeze({
						evaluatedAt: page.evaluatedAt,
						principal: page.principal,
						...(page.policyState === undefined ? {} : { policyState: page.policyState }),
						listCandidates: overrides.listCandidates
							? (request: Parameters<ListCandidates>[0]) =>
									(overrides.listCandidates as NonNullable<typeof overrides.listCandidates>)(
										request,
										page.listCandidates,
									)
							: page.listCandidates,
						readAccessBatch: overrides.readAccessBatch
							? (request: Parameters<ReadAccessBatch>[0]) =>
									(overrides.readAccessBatch as NonNullable<typeof overrides.readAccessBatch>)(
										request,
										page.readAccessBatch,
									)
							: page.readAccessBatch,
					} satisfies ConsistentPage),
				),
			);
		},
	};
}

let staticEpochs = 0;

/**
 * Give a test identity bracketed strict-page evidence with one fixed epoch and revision, for
 * tests whose identity does not change while a page is open. It is not a model of a real
 * provider: a real revision must advance on every change (`PagePrincipalEvidence`). The bracket
 * still compares the complete principal of its two reads, so a change while a page is open is
 * `changed`, never accepted; only a change-and-restore inside one page would go unseen, and these
 * tests make none.
 */
export function staticPageIdentity<TIdentity extends TenantIdentityAdapter>(
	identity: TIdentity,
): TIdentity {
	const epoch = `static-test-identity-${++staticEpochs}`;
	Object.defineProperty(identity, "resolvePagePrincipal", {
		configurable: true,
		value: async (input: { readonly tenantId: string; readonly subject: ResourceRef }) => ({
			principal: await identity.resolvePrincipal(input),
			expiryDependencies: [],
			epoch,
			revision: "1",
		}),
	});
	return identity;
}
