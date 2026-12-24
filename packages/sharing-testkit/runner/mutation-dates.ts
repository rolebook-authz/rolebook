import type {
	AdapterMutation,
	ApplyMutationRequest,
	SharingAdapter,
	SharingInvitation,
} from "@rolebook/sharing";
import { equal, truthy } from "../src/support.js";

/**
 * The rule that a store refuses a mutation with a date that is not a valid `Date`, and what each
 * admitted value does. Internal: the first-party stores run it on every driver. `adapter` holds the
 * resource with `owner` as its owner and no member.
 */
export async function refusesInvalidMutationDates(world: {
	readonly adapter: SharingAdapter;
	readonly tenantId: string;
	readonly resourceId: string;
	readonly resourceVersion: string;
	readonly owner: { readonly type: string; readonly id: string };
}): Promise<void> {
	const { adapter, tenantId, resourceId, owner } = world;
	const at = new Date("2026-01-01T00:00:00.000Z");
	const expiry = new Date("2100-01-01T00:00:00.000Z");
	const member = { type: "user", id: "member" };
	const key = { tenantId, resourceId };
	const read = async () => {
		const snapshot = await adapter.readAccess({ ...key, requiredEligibleSubjects: [owner] });
		truthy(snapshot, "the resource is readable");
		return snapshot;
	};
	let request = 0;
	let { sharingRevision } = await read();
	const apply = async (mutation: AdapterMutation, occurredAt = at) => {
		request += 1;
		const idempotencyKey = `date-${request}`;
		const result = await adapter.applyMutation({
			...key,
			expectedResourceVersion: world.resourceVersion,
			expectedSharingRevision: sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner],
			mutation,
			audit: {
				id: idempotencyKey,
				tenantId,
				resourceType: "project",
				resourceId,
				actor: owner,
				action: "member.granted",
				occurredAt,
				idempotencyKey,
			},
			idempotencyKey,
			idempotencyFingerprint: idempotencyKey,
		} satisfies ApplyMutationRequest);
		if (result.status === "applied") ({ sharingRevision } = result);
		return result;
	};
	const expiryOf = async () => {
		const { memberships } = await read();
		const [membership] = memberships;
		truthy(membership, "the member is stored");
		return membership.expiresAt?.toISOString();
	};

	const grant = { kind: "grantRole", subject: member, role: "viewer" } as const;
	const change = { kind: "changeRole", subject: member, role: "viewer" } as const;
	equal((await apply({ ...grant, expiresAt: expiry })).status, "applied", "a Date is stored");
	equal(await expiryOf(), expiry.toISOString(), "the grant's expiry");

	const invitation: SharingInvitation = {
		id: "invitation",
		recipient: { type: "email", email: "invitee@example.com" },
		role: "viewer",
		tokenDigest: "digest",
		expiresAt: expiry,
		createdAt: at,
		createdBy: owner,
	};
	const consume = {
		kind: "consumeInvitation",
		invitationId: "invitation",
		tokenDigest: "digest",
		recipient: invitation.recipient,
		subject: { type: "user", id: "invitee" },
	} as const;
	const issue = (dates: object) => ({
		kind: "issueInvitation" as const,
		invitation: { ...invitation, ...dates },
	});
	// Each names one date input. `never` stands for what a caller without types can pass.
	const inputs: readonly (readonly [
		name: string,
		run: (value: never) => Promise<unknown>,
		admits: { readonly undefined?: true; readonly null?: true },
	])[] = [
		["grantRole.expiresAt", (value) => apply({ ...grant, expiresAt: value }), { undefined: true }],
		[
			"changeRole.expiresAt",
			(value) => apply({ ...change, expiresAt: value }),
			{ undefined: true, null: true },
		],
		["issueInvitation.expiresAt", (value) => apply(issue({ expiresAt: value })), {}],
		["issueInvitation.createdAt", (value) => apply(issue({ createdAt: value })), {}],
		...(["membershipExpiresAt", "consumedAt", "revokedAt"] as const).map(
			(field) =>
				[
					`issueInvitation.${field}`,
					(value: never) => apply(issue({ [field]: value })),
					{ undefined: true },
				] as const,
		),
		["consumeInvitation.consumedAt", (value) => apply({ ...consume, consumedAt: value }), {}],
		[
			"revokeInvitation.revokedAt",
			(value) =>
				apply({
					kind: "revokeInvitation",
					invitationId: "invitation",
					revokedAt: value,
					revokedBy: owner,
				}),
			{},
		],
		// `null`, since a missing argument would select the default.
		["audit.occurredAt", (value) => apply(change, value ?? (null as never)), {}],
	];
	const before = await read();
	for (const [name, run, admits] of inputs)
		for (const [shown, value] of [
			["text", "2100-01-01T00:00:00.000500Z"],
			["empty text", ""],
			["a number", expiry.getTime()],
			["zero", 0],
			["false", false],
			["an invalid Date", new Date(Number.NaN)],
			["an object", { getTime: () => expiry.getTime() }],
			...(admits.null ? [] : [["null", null] as const]),
			...(admits.undefined ? [] : [["undefined", undefined] as const]),
		] as const) {
			const outcome = await run(value as never).then(
				(result) => JSON.stringify(result),
				(error: unknown) => String(error),
			);
			equal(outcome, "RangeError: Expected a valid Date", `${name} given ${shown}`);
		}
	equal(JSON.stringify(await read()), JSON.stringify(before), "a refused mutation changes nothing");

	const later = new Date("2101-01-01T00:00:00.000Z");
	for (const [expiresAt, stored, does] of [
		[undefined, expiry.toISOString(), "undefined keeps the expiry"],
		[later, later.toISOString(), "a Date replaces it"],
		[null, undefined, "null clears it"],
	] as const) {
		// `undefined` is passed as a property, not left out.
		const mutation = { ...change, role: `role-${request}`, expiresAt } as AdapterMutation;
		equal((await apply(mutation)).status, "applied", does);
		equal(await expiryOf(), stored, does);
	}
	const permanent = { ...grant, subject: { type: "user", id: "permanent" }, expiresAt: undefined };
	equal((await apply(permanent as never)).status, "applied", "undefined grants without an expiry");
}
