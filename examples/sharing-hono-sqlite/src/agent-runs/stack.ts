/**
 * Rolebook for pages: Sharing, protected writes and agent runs over the example's database file.
 *
 * The Better Auth kit in `../sharing.ts` has no delegated operations on SQLite, so this stack is
 * built from `@rolebook/sharing-sqlite` directly, on its own worker connections. It reads who is
 * eligible from Better Auth's `member` table and the `agent` table through one view.
 *
 * There are two grant services with two audiences. Runs are issued for `RUN_AUDIENCE`, which only
 * the agent-runs facade uses. The generic delegated HTTP routes serve `API_AUDIENCE`, so they
 * refuse a run's grant, whoever presents it.
 */
import type { ResourceRef } from "@rolebook/core";
import { createDelegatedDispatch, createSharingHandler } from "@rolebook/server";
import {
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type RestoreEpochAuthority,
	type TenantContext,
} from "@rolebook/sharing";
import {
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteSharingAdapter,
	type ImmediateSqliteTransaction,
	sharingTables,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import { createAgentRuns } from "@rolebook/sharing/agent-runs";
import { attemptAll, combineFailures } from "../cleanup.js";
import type { ExampleKeys } from "../config.js";
import { withoutInvitations } from "../sharing.js";
import {
	assertJobActive,
	createJobs,
	fenceCancellation,
	MAX_RUN_MS,
	recordBinding,
	verifyRun,
} from "./jobs.js";
import {
	IDENTITY_VIEW,
	JOURNAL_PREFIX,
	managedPage,
	pageDescriptor,
	pagePolicy,
	pageSharing,
} from "./pages.js";
import { createPageTools } from "./tools.js";

export const PAGE_SHARING_BASE_PATH = "/api/page-sharing";
export const RUN_AUDIENCE = "page-agent-runs";
export const API_AUDIENCE = "page-sharing-api";

/**
 * The restore epoch. A real deployment keeps it outside the database and changes it after restoring
 * a backup, which ends every run issued before. This example has one constant epoch.
 */
const RESTORE_EPOCH = "example-epoch-1";
const restoreEpochs: RestoreEpochAuthority = {
	async admitLease({ authority }) {
		return {
			authority,
			epochSequence: "1",
			generation: "1",
			restoreEpoch: RESTORE_EPOCH,
			observedAtMs: 0,
			expiresAtMs: 253_402_300_799_999,
		};
	},
};

/** The live incarnation of a page or folder, so a replaced one never inherits a run. */
async function resolveAnchor(
	tx: ImmediateSqliteTransaction,
	tenantId: string,
	ref: ResourceRef,
): Promise<{ readonly incarnationId: string } | undefined> {
	if (ref.type !== "folder" && ref.type !== "page") return undefined;
	const { rows } = await tx.query(
		ref.type === "folder"
			? "SELECT incarnation AS incarnation_id FROM folder WHERE organization_id = ? AND id = ?"
			: `SELECT incarnation_id FROM ${sharingTables(pageDescriptor).owner} WHERE tenant_id = ? AND resource_id = ?`,
		[tenantId, ref.id],
	);
	const incarnationId = rows[0]?.incarnation_id;
	return typeof incarnationId === "string" ? { incarnationId } : undefined;
}

export const onInternalError = (error: unknown) => console.error("agent run internal error", error);

/** No agent stack starts for a closing example. This is not a storage failure to try again after. */
export class ExampleClosedError extends Error {
	constructor() {
		super("The example is closed");
	}
}

export async function createAgentStack(options: {
	readonly databaseFile: string;
	readonly origin: string;
	readonly keys: ExampleKeys;
	/** The authenticated caller of the generic page Sharing API. Never a run credential. */
	readonly getContext: (request: Request) => Promise<TenantContext | undefined>;
}) {
	const { keys, origin } = options;
	const executor = createBunSqliteQueryExecutor({ filename: options.databaseFile });
	try {
		const projection = createSqliteLocalIdentityProjection({ table: IDENTITY_VIEW });
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: pageDescriptor,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: pagePolicy,
				resources: { page: { adapter, ...pageSharing } },
			}),
			policyStore: createSqlitePolicyStore({ executor }),
			identity: {
				resolvePrincipal: async ({ tenantId, subject }) =>
					(await projection.identity.resolvePrincipalInTransaction({ executor, tenantId, subject }))
						.principal,
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: createHmacInvitationTokens(keys.invitationKey),
		});

		const model = createDelegationGrantModel({
			delegableOperations: [
				{ profile: "check", permission: "page:read" },
				{ profile: "managed.update", permission: "page:update" },
			],
		});
		const registry = createDelegationFactRegistry({ version: "pages-1", entries: [] });
		const protectedWrites = (receivingAudience: string, anchors = resolveAnchor) =>
			createSqliteProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "example",
				authorityEpoch: RESTORE_EPOCH,
				journalPrefix: JOURNAL_PREFIX,
				managed: managedPage,
				delegatedWriteAuthority: {
					service: createDelegationGrantService({ model, registry, receivingAudience }),
					resolveAnchor: anchors,
				},
				delegatedAttempts: {
					source: restoreEpochs,
					key: keys.attemptKey,
					application: "rolebook-example",
					authoritySet: "pages",
					now: Date.now,
				},
			});

		// Rolebook resolves the anchors of every update in the update's own transaction, before it
		// writes the page, so that is where a cancelled job is refused.
		const runWrites = protectedWrites(RUN_AUDIENCE, async (tx, tenantId, ref) => {
			await assertJobActive(tx);
			return resolveAnchor(tx, tenantId, ref);
		});
		const runs = createAgentRuns({
			authority: {
				...fenceCancellation(runWrites.agentRunAuthority()),
				// Starting, checking and stopping a run are not updates, so they are not fenced.
				dispatch: protectedWrites(RUN_AUDIENCE).delegatedDispatchOptions(),
			},
			verifyRun: (credential: string) => verifyRun(executor, credential),
			maxRunTtlMs: MAX_RUN_MS,
			recordBinding,
			onInternalError,
		});
		return {
			executor,
			adapter,
			sharing,
			runs,
			jobs: createJobs(executor, runs, onInternalError),
			tools: createPageTools(executor, runs, onInternalError),
			/** The generic Sharing API for pages, delegated operations included. */
			handler: createSharingHandler({
				basePath: PAGE_SHARING_BASE_PATH,
				sharing: withoutInvitations(sharing),
				delegatedDispatch: createDelegatedDispatch(
					protectedWrites(API_AUDIENCE).delegatedDispatchOptions(),
				),
				allowedOrigins: [origin],
				getContext: options.getContext,
				onInternalError,
			}),
			close: () => executor.close(),
		};
	} catch (error) {
		throw combineFailures(error, ...(await attemptAll([() => executor.close()])));
	}
}

export type AgentStack = Awaited<ReturnType<typeof createAgentStack>>;
