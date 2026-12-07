import { expect, test } from "bun:test";
import { WIRE_MUTATION_FAILURE_CODES } from "@rolebook/http";
import { createSharingHandler } from "@rolebook/server";
import type { ResourceSharing, SharingResourceConfigurations } from "@rolebook/sharing";
import { createSharingClient, SharingHttpError } from "../src/index.js";
import { createFixture, editor, invitee, outsider, owner, project2, viewer } from "./fixture.js";

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** The real handler over the memory fixture, a client per actor, and every request path sent. */
function setup(wrap: (fetch: Fetch) => Fetch = (fetch) => fetch) {
	const fixture = createFixture();
	const actors = new Map(
		[owner, editor, viewer, invitee, outsider].map((actor) => [actor.id, fixture.context(actor)]),
	);
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: (request) => actors.get(request.headers.get("x-test-actor") ?? ""),
		onInternalError: () => {},
	});
	const paths: string[] = [];
	const fetch = wrap(async (input, init) => {
		paths.push(input.slice(input.lastIndexOf("/") + 1));
		return handler(new Request(input, init));
	});
	const as = (actor: string) =>
		createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			fetch,
			headers: { "x-test-actor": actor },
		});
	const ownerTenant = fixture.sharing.forTenant(fixture.context(owner));
	const revision = async () => {
		const described = await ownerTenant.describeAccess({ resource: project2 });
		if (!described.ok) throw new Error("project_2 is not readable");
		return described.access.sharingRevision;
	};
	const memberIds = async () => {
		const described = await ownerTenant.describeAccess({ resource: project2 });
		return described.ok ? described.access.members.map((member) => member.subject.id).sort() : [];
	};
	const elsewhere = (key: string) =>
		ownerTenant.execute({
			kind: "grantRole",
			resource: project2,
			subject: editor,
			role: "editor",
			idempotencyKey: key,
		});
	return { fixture, handler, paths, as, revision, memberIds, elsewhere };
}

const grant = (key: string, expectedSharingRevision?: string) => ({
	kind: "grantRole" as const,
	resource: project2,
	subject: invitee,
	role: "viewer",
	idempotencyKey: key,
	...(expectedSharingRevision === undefined ? {} : { expectedSharingRevision }),
});

test("a precondition at the current revision applies, through sharing.executeIfUnchanged", async () => {
	const { as, paths, revision, memberIds } = setup();
	const before = await revision();
	const applied = await as("owner").execute(grant("k-current", before));
	expect(applied).toMatchObject({ ok: true, code: "APPLIED" });
	expect(paths).toEqual(["sharing.executeIfUnchanged"]);
	expect(await memberIds()).toEqual(["invitee"]);
	expect(applied.ok && applied.sharingRevision).toBe(await revision());
});

test("a stale precondition is the SHARING_REVISION_CHANGED result, and nothing applies", async () => {
	const { as, revision, memberIds, elsewhere } = setup();
	const read = await revision();
	await elsewhere("k-elsewhere");
	const moved = await revision();
	const refused = await as("owner").execute(grant("k-stale", read));
	expect(refused).toEqual({ ok: false, code: "SHARING_REVISION_CHANGED" });
	expect(await memberIds()).toEqual(["editor"]);
	expect(await revision()).toBe(moved);
});

test("a change between the server's read and its commit is caught in the commit", async () => {
	const { fixture, as, revision, memberIds, elsewhere } = setup();
	const read = await revision();
	// The adapter write runs after core read the state at `read` and passed the precondition; an
	// intervening commit lands just before it, as a concurrent request would.
	const apply = fixture.adapter.applyMutation;
	let raced = false;
	fixture.adapter.applyMutation = (async (request) => {
		if (!raced && request.idempotencyKey === "k-raced") {
			raced = true;
			expect(request.expectedSharingRevision).toBe(read);
			await elsewhere("k-intervening");
		}
		return apply(request);
	}) as typeof apply;
	const refused = await as("owner").execute(grant("k-raced", read));
	expect(raced).toBe(true);
	expect(refused).toEqual({ ok: false, code: "SHARING_REVISION_CHANGED" });
	expect(await memberIds()).toEqual(["editor"]);
	// Without the precondition the same race is retried and applied, as before.
	raced = false;
	fixture.adapter.applyMutation = (async (request) => {
		if (!raced && request.idempotencyKey === "k-unconditional") {
			raced = true;
			await fixture.sharing.forTenant(fixture.context(owner)).execute({
				kind: "revokeMember",
				resource: project2,
				subject: editor,
				idempotencyKey: "k-intervening-2",
			});
		}
		return apply(request);
	}) as typeof apply;
	expect(await as("owner").execute(grant("k-unconditional"))).toMatchObject({
		ok: true,
		code: "APPLIED",
	});
	expect(await memberIds()).toEqual(["invitee"]);
});

test("a committed conditional command replays as ALREADY_APPLIED after its revision moved", async () => {
	const { as, revision, elsewhere } = setup();
	const read = await revision();
	const first = await as("owner").execute(grant("k-replay", read));
	expect(first).toMatchObject({ ok: true, code: "APPLIED" });
	const committed = first.ok ? first.sharingRevision : "";
	// Its own write moved the revision, and so does a later change by someone else.
	expect(await as("owner").execute(grant("k-replay", read))).toEqual({
		ok: true,
		code: "ALREADY_APPLIED",
		sharingRevision: committed,
	});
	await elsewhere("k-later");
	expect(await as("owner").execute(grant("k-replay", read))).toEqual({
		ok: true,
		code: "ALREADY_APPLIED",
		sharingRevision: committed,
	});
	// The precondition is not part of the command's identity: an unconditional retry replays too.
	expect(await as("owner").execute(grant("k-replay"))).toMatchObject({ code: "ALREADY_APPLIED" });
	// The same key for a different command is still a conflict, never a replay or a stale answer.
	const other = await as("owner").execute({ ...grant("k-replay", read), role: "editor" });
	expect(other).toEqual({ ok: false, code: "CONFLICT" });
});

test("authorization and tenancy answer exactly as for the unconditional command", async () => {
	const { as, revision, memberIds } = setup();
	const current = await revision();
	for (const actor of ["viewer", "outsider"]) {
		const unconditional = await as(actor).execute(grant(`k-${actor}-plain`));
		expect(unconditional.ok).toBe(false);
		// A current and a wrong revision both get the unconditional refusal: no revision oracle.
		for (const expected of [current, "999"]) {
			const result = await as(actor).execute(grant(`k-${actor}-${expected}`, expected));
			expect({ actor, result }).toEqual({ actor, result: unconditional });
		}
	}
	expect(await memberIds()).toEqual([]);
});

test("a server that predates the operation refuses it, and no unconditional command is sent", async () => {
	const { as, paths, revision, memberIds } = setup((fetch) => async (input, init) => {
		if (input.endsWith("/sharing.executeIfUnchanged")) {
			paths.push("sharing.executeIfUnchanged");
			// The handler of an older release: an operation it does not know.
			return new Response(
				JSON.stringify({ error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" } }),
				{ status: 404, headers: { "content-type": "application/json" } },
			);
		}
		return fetch(input, init);
	});
	const failure = await as("owner")
		.execute(grant("k-old", await revision()))
		.catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(SharingHttpError);
	expect(failure).toMatchObject({ status: 404, code: "UNKNOWN_OPERATION" });
	expect(paths).toEqual(["sharing.executeIfUnchanged"]);
	expect(await memberIds()).toEqual([]);
});

test("a present but malformed precondition is never sent as an unconditional command", async () => {
	const { as, paths, memberIds } = setup();
	for (const expectedSharingRevision of [null, "", 7]) {
		const key = `k-bad-${String(expectedSharingRevision)}`;
		const command = { ...grant(key), expectedSharingRevision };
		const result = await as("owner").execute(command as never);
		// Refused by the library (a 200 NOT_FOUND_OR_DENIED), never applied.
		expect(result).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	}
	expect(new Set(paths)).toEqual(new Set(["sharing.executeIfUnchanged"]));
	expect(await memberIds()).toEqual([]);
});

test("every library command refusal round-trips as a result, not UNEXPECTED_RESPONSE", async () => {
	const fixture = createFixture();
	for (const code of WIRE_MUTATION_FAILURE_CODES) {
		// A sharing instance that refuses every command with this code, as a versioned one does with
		// POLICY_GENERATION_CHANGED, TENANT_ROLES_CHANGED or POLICY_UNAVAILABLE.
		const refusing: ResourceSharing<SharingResourceConfigurations> = {
			...fixture.sharing,
			forTenant: (context) => ({
				...fixture.sharing.forTenant(context),
				execute: async () => ({ ok: false, code }),
			}),
		};
		const handler = createSharingHandler({
			sharing: refusing,
			basePath: "/api/sharing",
			getContext: () => fixture.context(owner),
		});
		const client = createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			fetch: (input, init) => handler(new Request(input, init)),
		});
		expect({ code, result: await client.execute(grant("k-code")) }).toEqual({
			code,
			result: { ok: false, code },
		});
		expect({ code, result: await client.execute(grant("k-code", "1")) }).toEqual({
			code,
			result: { ok: false, code },
		});
	}
});
