import { runInNewContext } from "node:vm";
import type {
	AdapterMutation,
	ApplyMutationRequest,
	SharingAdapter,
	SharingInvitation,
} from "@rolebook/sharing";
import { bindMutationHooks } from "@rolebook/sharing/internal/transaction-runtime";
import { equal, truthy } from "../src/support.js";

/**
 * The rule that a store refuses a mutation with a date that is not a valid `Date`, and what each
 * admitted value does. Internal: the first-party stores run it on every driver. `adapter` holds the
 * resource with `owner` as its owner and no member. With `hooked`, the store also runs the mutation
 * hooks bound to a request.
 */
export async function refusesInvalidMutationDates(world: {
	readonly adapter: SharingAdapter;
	readonly tenantId: string;
	readonly resourceId: string;
	readonly resourceVersion: string;
	readonly owner: { readonly type: string; readonly id: string };
	readonly hooked?: true;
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
	const requestFor = (mutation: AdapterMutation, auditFields: object = {}, on = resourceId) => {
		request += 1;
		const idempotencyKey = `date-${request}`;
		return {
			tenantId,
			resourceId: on,
			expectedResourceVersion: world.resourceVersion,
			expectedSharingRevision: sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner],
			mutation,
			audit: {
				id: idempotencyKey,
				tenantId,
				resourceType: "project",
				resourceId: on,
				actor: owner,
				action: "member.granted",
				occurredAt: at,
				idempotencyKey,
				...auditFields,
			},
			idempotencyKey,
			idempotencyFingerprint: idempotencyKey,
		} satisfies ApplyMutationRequest;
	};
	// How a request reaches the store: as it is built, or with properties behind getters.
	let pass = (built: ApplyMutationRequest) => built;
	const send = async (built: ApplyMutationRequest) => {
		const result = await adapter.applyMutation(pass(built));
		if (result.status === "applied") ({ sharingRevision } = result);
		return result;
	};
	const apply = async (...input: Parameters<typeof requestFor>) => send(requestFor(...input));
	const expiryOf = async (id = member.id) => {
		const { memberships } = await read();
		const membership = memberships.find(({ subject }) => subject.id === id);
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
		run: (value: never, on: string) => Promise<unknown>,
		admits: { readonly undefined?: true; readonly null?: true },
	])[] = [
		[
			"grantRole.expiresAt",
			(value, on) => apply({ ...grant, expiresAt: value }, {}, on),
			{ undefined: true },
		],
		[
			"changeRole.expiresAt",
			(value, on) => apply({ ...change, expiresAt: value }, {}, on),
			{ undefined: true, null: true },
		],
		["issueInvitation.expiresAt", (value, on) => apply(issue({ expiresAt: value }), {}, on), {}],
		["issueInvitation.createdAt", (value, on) => apply(issue({ createdAt: value }), {}, on), {}],
		...(["membershipExpiresAt", "consumedAt", "revokedAt"] as const).map(
			(field) =>
				[
					`issueInvitation.${field}`,
					(value: never, on: string) => apply(issue({ [field]: value }), {}, on),
					{ undefined: true },
				] as const,
		),
		[
			"consumeInvitation.consumedAt",
			(value, on) => apply({ ...consume, consumedAt: value }, {}, on),
			{},
		],
		[
			"revokeInvitation.revokedAt",
			(value, on) =>
				apply(
					{
						kind: "revokeInvitation",
						invitationId: "invitation",
						revokedAt: value,
						revokedBy: owner,
					},
					{},
					on,
				),
			{},
		],
		["audit.occurredAt", (value, on) => apply(change, { occurredAt: value }, on), {}],
	];
	const before = await read();
	for (const form of ["plain", ...concealments] as const)
		for (const [name, run, admits] of inputs) {
			// Only the date in question: without another one the request is refused for that.
			const field = name.slice(name.indexOf(".") + 1);
			pass = form === "plain" ? (built) => built : concealing(form, new Set([field]));
			for (const [shown, value] of [
				["text", "2100-01-01T00:00:00.000500Z"],
				["empty text", ""],
				["a number", expiry.getTime()],
				["zero", 0],
				["false", false],
				["an invalid Date", new Date(Number.NaN)],
				["an object", { getTime: () => expiry.getTime() }],
				[
					"an invalid Date with its own getTime",
					Object.assign(new Date(Number.NaN), { getTime: () => expiry.getTime() }),
				],
				...(admits.null ? [] : [["null", null] as const]),
				...(admits.undefined ? [] : [["undefined", undefined] as const]),
			] as const) {
				// On a resource that does not exist, only a check that comes before every read refuses it.
				for (const on of [resourceId, "absent"]) {
					const outcome = await run(value as never, on).then(
						(result) => JSON.stringify(result),
						(error: unknown) => String(error),
					);
					equal(
						outcome,
						"RangeError: Expected a valid Date",
						`${form} ${name} given ${shown} on ${on}`,
					);
				}
			}
		}
	pass = (built) => built;
	for (const missing of [null, undefined, "text"] as never[])
		for (const [name, built] of [
			["request", missing],
			["mutation", requestFor(missing)],
			["audit event", { ...requestFor(change), audit: missing }],
			["invitation", requestFor({ kind: "issueInvitation", invitation: missing })],
			["mutation kind", requestFor({ ...change, kind: missing })],
		] as const) {
			const refused = await send(built).then(
				() => false,
				(error: unknown) => error instanceof TypeError,
			);
			truthy(refused, `a request whose ${name} is ${missing} is refused`);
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

	// Each property is read once, so what was checked is what is stored.
	const changeTo = (expiresAt: unknown) =>
		({ ...change, role: `role-${request}`, expiresAt }) as AdapterMutation;
	const once = { type: "user", id: "once" };
	const granted = answering({ ...grant, subject: once }, "expiresAt", expiry, undefined);
	equal((await apply(granted)).status, "applied", "a date that is readable once is granted");
	equal(await expiryOf(once.id), expiry.toISOString(), "the first answer is the grant's expiry");
	const changed = answering(changeTo(undefined), "expiresAt", later, null);
	equal((await apply(changed)).status, "applied", "a date that is readable once is set");
	equal(await expiryOf(), later.toISOString(), "the first answer is the new expiry");
	for (const property of ["audit", "mutation"] as const) {
		const plain = requestFor(changeTo(expiry));
		const built = answering(plain, property, plain[property], undefined);
		equal((await send(built)).status, "applied", `${property} is read once`);
	}
	const { audit, ...rest } = requestFor(changeTo(expiry));
	const named = { ...rest, audit: answering(audit, "id", audit.id, undefined) };
	equal((await send(named)).status, "applied", "the audit ID is read once");

	const held = new Date(later);
	const pending = apply(changeTo(held));
	held.setUTCFullYear(2999);
	equal((await pending).status, "applied", "a Date the caller changes afterwards is stored");
	equal(await expiryOf(), later.toISOString(), "the expiry is the one at the call");

	const foreign: unknown = runInNewContext(`new Date(${expiry.getTime()})`);
	truthy(!(foreign instanceof Date), "the Date is another realm's");
	equal((await apply(changeTo(foreign))).status, "applied", "another realm's Date is stored");
	equal(await expiryOf(), expiry.toISOString(), "the expiry another realm's Date holds");

	const distant = new Date("2999-01-01T00:00:00.000Z");
	const disguised = Object.assign(new Date(distant), { getTime: () => 0 });
	equal((await apply(changeTo(disguised))).status, "applied", "a disguised Date is stored");
	equal(await expiryOf(), distant.toISOString(), "the expiry the Date holds, not its own answer");

	// A getter that is inherited or not enumerable counts as much as a plain property.
	const fact = { type: "workspace.role", tenantId, subject: owner, values: {} };
	for (const how of concealments) {
		const applied = async (mutation: AdapterMutation, does: string) =>
			equal((await apply(mutation)).status, "applied", `${how} ${does}`);

		const alone = { type: "user", id: `alone-${how}` };
		pass = concealing(how, new Set(["expiresAt"]));
		await applied({ ...grant, subject: alone, expiresAt: expiry }, "expiresAt is granted");
		equal(await expiryOf(alone.id), expiry.toISOString(), `the grant's ${how} expiry`);
		pass = concealing(how, new Set(["kind"]));
		await applied({ kind: "revokeMember", subject: alone }, "kind is applied");
		const left = (await read()).memberships.some(({ subject }) => subject.id === alone.id);
		equal(left, false, `the mutation of an ${how} kind took effect`);

		for (const [field, value, expected] of [
			["requiredAuthorizationFacts", [fact], "invalid"],
			["reliedAuthorityExpiries", [1], "conflict"],
		] as const) {
			pass = concealing(how, new Set([field]));
			const fenced = await send({ ...requestFor(changeTo(expiry)), [field]: value });
			equal(fenced.status, expected, `${how} ${field} fences the mutation`);
		}

		// Every property of the request, its audit event, its mutation and its invitation.
		pass = concealing(how);
		const guest = { type: "user", id: `guest-${how}` };
		const recipient = { type: "subject", subject: guest } as const;
		const issued = (id: string, dates: object = {}) => ({
			kind: "issueInvitation" as const,
			invitation: { ...invitation, id, tokenDigest: id, recipient, ...dates },
		});
		const accept = (id: string) =>
			({
				...consume,
				invitationId: id,
				tokenDigest: id,
				recipient,
				subject: guest,
				consumedAt: at,
			}) as const;
		await applied({ ...grant, subject: alone, expiresAt: expiry }, "grantRole");
		equal(await expiryOf(alone.id), expiry.toISOString(), `the ${how} grant's expiry`);
		await applied({ ...change, subject: alone, expiresAt: later }, "changeRole");
		equal(await expiryOf(alone.id), later.toISOString(), `the ${how} change's expiry`);
		await applied({ ...change, subject: alone, role: "editor" }, "changeRole without an expiry");
		equal(await expiryOf(alone.id), later.toISOString(), `the ${how} change keeps the expiry`);
		await applied({ ...change, subject: alone, expiresAt: null }, "changeRole to no expiry");
		equal(await expiryOf(alone.id), undefined, `the ${how} change clears the expiry`);
		await applied({ kind: "revokeMember", subject: alone }, "revokeMember");
		await applied(issued(`kept-${how}`, { membershipExpiresAt: later }), "issueInvitation");
		await applied(accept(`kept-${how}`), "consumeInvitation");
		equal(await expiryOf(guest.id), later.toISOString(), `the ${how} invitation's expiry`);
		const withdrawn = `withdrawn-${how}`;
		await applied(issued(withdrawn), "issueInvitation");
		await applied(
			{ kind: "revokeInvitation", invitationId: withdrawn, revokedAt: at, revokedBy: owner },
			"revokeInvitation",
		);
		equal((await apply(accept(withdrawn))).status, "invalid", `the ${how} revocation is stored`);
		await applied(
			{ kind: "transferOwnership", to: guest, formerOwnerRole: "editor" },
			"transferOwnership",
		);
		const { ownership, memberships } = await read();
		equal(ownership.subject.id, guest.id, `the ${how} new owner`);
		const former = memberships.find(({ subject }) => subject.id === owner.id);
		equal(former?.role, "editor", `the ${how} former owner's role`);
		await applied({ kind: "transferOwnership", to: owner }, "transferOwnership back");
	}
	pass = (built) => built;

	if (world.hooked) {
		const ran: string[] = [];
		const result = await send(
			bindMutationHooks(requestFor(changeTo(expiry)), {
				deadline: { remainingMs: () => 60_000 },
				enter: async () => void ran.push("enter"),
				beforeCommit: async (_tx, revision) => void ran.push(revision),
			}),
		);
		equal(result.status, "applied", "a mutation with hooks is applied");
		equal(ran.join(), `enter,${sharingRevision}`, "the hooks bound to the request ran");
	}
}

/** A copy of `target` whose `property` gives `first` when it is read, and `next` after that. */
function answering<T extends object>(
	target: T,
	property: string,
	first: unknown,
	next: unknown,
): T {
	let reads = 0;
	return Object.defineProperty({ ...target }, property, {
		enumerable: true,
		get: () => (reads++ === 0 ? first : next),
	});
}

export const concealments = ["inherited", "non-enumerable"] as const;
type Concealment = (typeof concealments)[number];

/**
 * Puts the named properties of a request, its audit event, its mutation and its invitation behind
 * getters that a spread does not copy, and that throw when they are read again. All without `names`.
 */
export function concealing(how: Concealment, names?: ReadonlySet<string>) {
	const conceal = <T extends object>(target: T): T => {
		const getters: object = {};
		const plain = {};
		for (const [name, value] of Object.entries(target)) {
			if (names && !names.has(name)) {
				Object.assign(plain, { [name]: value });
				continue;
			}
			let read = false;
			Object.defineProperty(getters, name, {
				enumerable: how === "inherited",
				get() {
					if (read) throw new Error(`${name} was read twice`);
					read = true;
					return value;
				},
			});
		}
		return (
			how === "inherited"
				? Object.assign(Object.create(getters), plain)
				: Object.defineProperties(plain, Object.getOwnPropertyDescriptors(getters))
		) as T;
	};
	return (built: ApplyMutationRequest): ApplyMutationRequest => {
		const { mutation } = built;
		return conceal({
			...built,
			audit: conceal(built.audit),
			mutation: conceal(
				mutation.kind === "issueInvitation"
					? { ...mutation, invitation: conceal(mutation.invitation) }
					: mutation,
			),
		});
	};
}
