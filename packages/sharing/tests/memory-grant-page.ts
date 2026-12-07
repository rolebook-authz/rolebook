import type { DelegationGrantPageQuery, DelegationGrantRow } from "../src/index.js";

export function memoryGrantPage(
	rows: Iterable<DelegationGrantRow>,
	page: DelegationGrantPageQuery,
) {
	const { tenantId, actor, after, now, includeInactive, take } = page;
	return [...rows]
		.filter(
			(row) =>
				row.tenantId === tenantId &&
				row.audience === page.audience &&
				((row.rootSubjectType === actor.type && row.rootSubjectId === actor.id) ||
					(row.issuerType === actor.type && row.issuerId === actor.id)) &&
				(includeInactive ||
					(row.revokedAt === null && row.notBefore <= now && now < row.expiresAt)) &&
				Buffer.compare(Buffer.from(row.id), Buffer.from(after)) > 0,
		)
		.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)))
		.slice(0, take);
}
