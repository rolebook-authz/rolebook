// One application request, turned into the input of each engine. Neither input is derived from the other.

/** Two tenants may use the same local ID, so a tenant row is keyed by both, as in the guide. */
export const tenantKey = (tenant, id) => JSON.stringify([tenant, id]);

/** What the application stores and loads for Rolebook: assignments of one user, and one resource. */
export const assignmentsOf = (assignments, user) =>
	assignments
		.filter((row) => row.user === user)
		.map(({ role, scope: { type, id, tenant }, appliesTo }) => ({
			subject: { type: "user", id: user },
			role,
			scope: {
				resource: { type, id: tenant === undefined ? id : tenantKey(tenant, id) },
				appliesTo,
			},
		}));

export const subjectOf = ({ user, subject }) => ({
	type: "user",
	id: user,
	...(subject ? { attributes: subject } : {}),
});

export function resourceOf({ type, object, tenant, parents = [], attributes = {} }) {
	return {
		ref: { type, id: tenant === undefined ? object : tenantKey(tenant, object) },
		ancestors:
			tenant === undefined
				? parents.map(([parentType, id]) => ({ type: parentType, id }))
				: [{ type: "tenant", id: tenant }],
		attributes,
	};
}

/** The values passed to `enforce`, in the order of the model's request definition. */
const CASBIN_REQUEST = {
	flat: ({ user, object, action }) => [user, object, action],
	domain: ({ user, tenant, object, action }) => [user, tenant, object, action],
	abac: ({ user, subject, tenant, attributes, action }) => [
		{ id: user, ...subject },
		tenant,
		attributes,
		action,
	],
	scaling: ({ user, tenant, type, attributes, action }) => [
		user,
		tenant,
		`${type}/${attributes.slot}`,
		action,
	],
};
export const casbinRequest = (format, request) => CASBIN_REQUEST[format](request);

/** The application's own tenant check. It runs before any engine and needs neither of them. */
export function loadRow(rows, session, key) {
	const row = rows.find((each) => each.key === key);
	return row?.tenant === session ? "LOADED" : "NOT_FOUND";
}

/** A thrown or rejected error is an outcome of its own and never counts as a denial. */
const failed = (kind, error) =>
	`${kind}:${error instanceof Error ? error.constructor.name : typeof error}`;

export function settle(run, read) {
	try {
		return read(run());
	} catch (error) {
		return failed("THROWN", error);
	}
}
export async function settleAsync(run, read) {
	try {
		return read(await run());
	} catch (error) {
		return failed("REJECTED", error);
	}
}
