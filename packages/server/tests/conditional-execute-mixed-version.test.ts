import { expect, test } from "bun:test";
import type {
	ResourceSharing,
	SharingCommand,
	SharingResourceConfigurations,
	TenantSharing,
} from "@rolebook/sharing";
import { createSharingCore } from "../src/core.js";
import { createFixture, invitee, owner, project2 } from "./fixture.js";
import { actorsOf, handlerFor, jsonBody, post } from "./harness.js";

type Fixture = ReturnType<typeof createFixture>;
type Tenant = TenantSharing<SharingResourceConfigurations>;

const command = (key: string) => ({
	kind: "grantRole",
	resource: project2,
	subject: invitee,
	role: "viewer",
	idempotencyKey: key,
});

async function revisionOf(fixture: Fixture): Promise<string> {
	const described = await fixture.sharing
		.forTenant(fixture.context(owner))
		.describeAccess({ resource: project2 });
	if (!described.ok) throw new Error("project_2 is not readable");
	return described.access.sharingRevision;
}

async function members(fixture: Fixture): Promise<string[]> {
	const described = await fixture.sharing
		.forTenant(fixture.context(owner))
		.describeAccess({ resource: project2 });
	return described.ok ? described.access.members.map((member) => member.subject.id) : [];
}

/**
 * A tenant of a release that predates the precondition, as an allowed peer range still installs:
 * it names only the methods it knows, and its `execute` copies only the fields it knows, so an
 * `expectedSharingRevision` would be dropped and the command applied unconditionally.
 */
function olderTenant(current: Tenant, calls: unknown[], extra: object = {}): Tenant {
	return Object.defineProperties(
		{
			authorize: (input: never) => current.authorize(input),
			describeAccess: (input: never) => current.describeAccess(input),
			execute: (input: SharingCommand<SharingResourceConfigurations>) => {
				calls.push(input);
				const { expectedSharingRevision: _ignored, ...known } = input;
				return current.execute(known);
			},
		},
		Object.getOwnPropertyDescriptors(extra),
	) as unknown as Tenant;
}

function sharingWith(fixture: Fixture, tenant: (current: Tenant) => Tenant) {
	return {
		...fixture.sharing,
		forTenant: (context) => tenant(fixture.sharing.forTenant(context)),
	} as ResourceSharing<SharingResourceConfigurations>;
}

/** The two dispatch entries: the handler, and the core Better Auth answers through. */
function entries(sharing: ResourceSharing<SharingResourceConfigurations>, fixture: Fixture) {
	const actors = actorsOf(fixture);
	const core = createSharingCore({ sharing, onInternalError: () => {} });
	return {
		handler: handlerFor(fixture, { sharing, onInternalError: () => {} }),
		core: (request: Request) =>
			core.run({
				operation: new URL(request.url).pathname.split("/").at(-1) as never,
				request,
				context: actors.get(request.headers.get("x-test-actor") ?? "") ?? fixture.context(owner),
				headers: new Headers(),
			}),
	};
}

test("a tenant that predates the precondition is refused before its execute is called", async () => {
	for (const flag of [
		{},
		{ conditionalExecution: false },
		{ conditionalExecution: "true" },
		{
			get conditionalExecution() {
				throw new Error("unreadable");
			},
		},
	]) {
		const fixture = createFixture();
		const calls: unknown[] = [];
		const sharing = sharingWith(fixture, (current) => olderTenant(current, calls, flag));
		const read = await revisionOf(fixture);
		for (const [entry, dispatch] of Object.entries(entries(sharing, fixture))) {
			const response = await post(dispatch, "owner", "sharing.executeIfUnchanged", {
				command: command(`old-${entry}`),
				expectedSharingRevision: read,
			});
			expect({ entry, flag, status: response.status }).toEqual({ entry, flag, status: 404 });
			expect(await jsonBody(response)).toEqual({
				error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" },
			});
			// The refusal order of a malformed body is unchanged: decoding answers first.
			const missing = await post(dispatch, "owner", "sharing.executeIfUnchanged", {
				command: command(`old-missing-${entry}`),
			});
			expect(missing.status).toBe(400);
		}
		expect(calls).toEqual([]);
		expect(await members(fixture)).toEqual([]);
		expect(await revisionOf(fixture)).toBe(read);
		// The same older tenant still serves the ordinary command, as before.
		const plain = await post(handlerFor(fixture, { sharing }), "owner", "sharing.execute", {
			command: command("old-plain"),
		});
		expect(await jsonBody(plain)).toMatchObject({ ok: true, code: "APPLIED" });
		expect(calls).toHaveLength(1);
	}
});

test("a decorator that spreads a current tenant keeps the capability through its own execute", async () => {
	const fixture = createFixture();
	const calls: unknown[] = [];
	const sharing = sharingWith(fixture, (current) => ({
		...current,
		execute: (input) => {
			calls.push(input);
			return current.execute(input);
		},
	}));
	const read = await revisionOf(fixture);
	for (const dispatch of Object.values(entries(sharing, fixture))) {
		const response = await post(dispatch, "owner", "sharing.executeIfUnchanged", {
			command: command("decorated"),
			expectedSharingRevision: read,
		});
		expect(await jsonBody(response)).toMatchObject({ ok: true });
	}
	expect(calls).toEqual([
		{ ...command("decorated"), expectedSharingRevision: read },
		{ ...command("decorated"), expectedSharingRevision: read },
	]);
	expect(await members(fixture)).toEqual(["invitee"]);
});

test("a precondition beside an ordinary sharing.execute command is refused, not dropped", async () => {
	const fixture = createFixture();
	const read = await revisionOf(fixture);
	for (const dispatch of Object.values(entries(fixture.sharing, fixture))) {
		for (const expectedSharingRevision of [read, "999", null, ""]) {
			const response = await post(dispatch, "owner", "sharing.execute", {
				command: command(`beside-${expectedSharingRevision}`),
				expectedSharingRevision,
			});
			expect(response.status).toBe(400);
			expect(await jsonBody(response)).toMatchObject({
				error: { code: "INVALID_REQUEST", issues: [{ path: "expectedSharingRevision" }] },
			});
		}
	}
	expect(await members(fixture)).toEqual([]);
	expect(await revisionOf(fixture)).toBe(read);
});

test("an own undefined precondition is malformed in the library, never unconditional", async () => {
	const fixture = createFixture();
	const tenant = fixture.sharing.forTenant(fixture.context(owner));
	expect(tenant.conditionalExecution).toBe(true);
	expect(
		await tenant.execute({ ...command("undefined"), expectedSharingRevision: undefined } as never),
	).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	expect(await members(fixture)).toEqual([]);
});
