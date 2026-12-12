import { type TenantIdentityAdapter, validOpaqueId } from "@rolebook/sharing";
import type { PostgresPageIdentity } from "./consistent-page.js";
import type {
	PostgresAuthorizationFactFence,
	PostgresEligibilityFence,
	PostgresEligibilityReader,
} from "./eligibility.js";
import { createPostgresLocalIdentityProjection } from "./local-identity-projection.js";
import type { QualifiedIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor } from "./sql.js";

const authorities = new WeakMap<
	TenantIdentityAdapter,
	{
		readonly executor: ParameterizedSqlExecutor;
		readonly tenantId: string;
		readonly projection: ReturnType<typeof createPostgresLocalIdentityProjection>;
	}
>();

/** Internal. Only the original source proves the pinned account authority. */
export function localAccountAuthority(source: TenantIdentityAdapter) {
	return authorities.get(source);
}

/**
 * Accounts in an application's authoritative local table. The authenticated principal's
 * subject type distinguishes e.g. a user from a non-login service with the same ID.
 * Keep the original projection and source together for transaction and page evidence.
 */
export function createPostgresLocalIdentityAdapter(options: {
	readonly executor: ParameterizedSqlExecutor;
	readonly table: QualifiedIdentifier;
	readonly tenantId: string;
}): {
	readonly source: TenantIdentityAdapter;
	readonly projection: ReturnType<typeof createPostgresLocalIdentityProjection>;
	readonly adapterOptions: {
		readonly executor: ParameterizedSqlExecutor;
		readonly lockEligibleSubjects: PostgresEligibilityFence;
		readonly readEligibleSubjects: PostgresEligibilityReader;
		readonly revalidateAuthorizationFacts: PostgresAuthorizationFactFence;
		readonly pageIdentity: PostgresPageIdentity;
	};
} {
	const { executor, table, tenantId: pinned } = options;
	const projection = createPostgresLocalIdentityProjection({ table, tenantId: pinned });
	const source: TenantIdentityAdapter = Object.freeze<TenantIdentityAdapter>({
		async resolvePrincipal({ tenantId, subject }) {
			const { type, id } = subject;
			if (!validOpaqueId(type) || !validOpaqueId(id))
				throw new TypeError("Invalid local identity subject");
			const { principal, expiryDependencies } =
				await projection.identity.resolvePrincipalInTransaction({
					executor,
					tenantId,
					subject: { type, id },
				});
			// Ordinary Sharing only receives the principal. Transactional readers keep the
			// exact SQL expiry separately and require the original projection fact shape.
			const expiry = expiryDependencies[0];
			if (expiry === undefined || !principal.authorizationFacts) return principal;
			const expiresAt = Date.parse(expiry);
			return {
				...principal,
				authorizationFacts: principal.authorizationFacts.map((fact) => ({ ...fact, expiresAt })),
			};
		},
		async matchesInvitationRecipient({ tenantId, principal, recipient }) {
			if (
				tenantId !== pinned ||
				principal.eligible !== true ||
				principal.group === true ||
				principal.tenantScope.type !== "tenant" ||
				principal.tenantScope.id !== pinned ||
				recipient.type !== "subject"
			)
				return false;
			const { type, id } = principal.subject;
			if (type !== recipient.subject.type || id !== recipient.subject.id) return false;
			// Recheck the account even if the caller retained a previously eligible principal.
			const current = await source.resolvePrincipal({ tenantId, subject: { type, id } });
			return current.eligible && current.group !== true;
		},
	});
	const adapterOptions = Object.freeze({
		executor,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		readEligibleSubjects: projection.readEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		pageIdentity: Object.freeze({ source, resolver: projection.identity }),
	});
	authorities.set(source, Object.freeze({ executor, tenantId: pinned, projection }));
	return Object.freeze({ source, projection, adapterOptions });
}
