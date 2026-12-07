import type { ResourceRef } from "@rolebook/core";
/**
 * Contract-case support for strict listing pages (ROLEBOOK-33). A listing reads through the
 * adapter's `runConsistentPage` session, so a case that needs to act between a page's reads wraps
 * the session, never the adapter's own `listCandidates`/`readAccessBatch` (which a strict page
 * does not call). Not exported from the package root.
 */
import type {
	ConsistentPage,
	ConsistentPageInput,
	SharingAdapter,
	TenantIdentityAdapter,
	TenantPrincipal,
} from "@rolebook/sharing";

export interface PageReadObserver {
	/** After each candidate read of a page; `call` counts from 1 within the page. */
	readonly afterCandidates?: (call: number) => void | Promise<void>;
	/** After each hydration read of a page; `call` counts from 1 within the page. */
	readonly afterHydration?: (call: number) => void | Promise<void>;
	/** When a page session opened, with its `evaluatedAt`. */
	readonly onPage?: (evaluatedAt: string) => void | Promise<void>;
}

/** `adapter` with every strict page session observed; every other member is the adapter's. */
export function observePageReads(
	adapter: SharingAdapter,
	observer: PageReadObserver,
): SharingAdapter {
	const run = adapter.runConsistentPage;
	if (!run) throw new TypeError("The adapter offers no strict listing page");
	return {
		...adapter,
		runConsistentPage<T>(
			input: ConsistentPageInput,
			operation: (page: ConsistentPage) => Promise<T>,
		): Promise<T> {
			return run.call<
				SharingAdapter,
				[ConsistentPageInput, (page: ConsistentPage) => Promise<T>],
				Promise<T>
			>(adapter, input, async (page) => {
				let candidates = 0;
				let batches = 0;
				await observer.onPage?.(page.evaluatedAt);
				return operation(
					Object.freeze({
						evaluatedAt: page.evaluatedAt,
						principal: page.principal,
						...(page.policyState === undefined ? {} : { policyState: page.policyState }),
						async listCandidates(request) {
							const answer = await page.listCandidates(request);
							candidates += 1;
							await observer.afterCandidates?.(candidates);
							return answer;
						},
						async readAccessBatch(request) {
							const answer = await page.readAccessBatch(request);
							batches += 1;
							await observer.afterHydration?.(batches);
							return answer;
						},
					} satisfies ConsistentPage),
				);
			});
		},
	};
}

/**
 * Bracketed strict-page evidence for an in-process fixture identity: one epoch for the fixture's
 * lifetime and a revision the fixture advances (`advance()`) on every change it makes to what the
 * identity answers. The bracket compares the complete principal of both reads as well.
 */
export function revisionedFixtureIdentity(
	resolve: (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}) => TenantPrincipal | Promise<TenantPrincipal>,
	matchesInvitationRecipient: TenantIdentityAdapter["matchesInvitationRecipient"],
): TenantIdentityAdapter & { advance(): void } {
	const epoch = `fixture-${Math.random().toString(36).slice(2)}`;
	let revision = 1;
	return {
		async resolvePrincipal(input) {
			return resolve(input);
		},
		async resolvePagePrincipal(input) {
			return {
				principal: await resolve(input),
				expiryDependencies: [],
				epoch,
				revision: String(revision),
			};
		},
		matchesInvitationRecipient,
		advance() {
			revision += 1;
		},
	};
}
