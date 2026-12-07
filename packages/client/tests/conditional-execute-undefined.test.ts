import { expect, test } from "bun:test";
import { createSharingHandler } from "@rolebook/server";
import { createSharingClient, SharingHttpError } from "../src/index.js";
import { createFixture, invitee, owner, project2 } from "./fixture.js";

test("an explicit undefined precondition is sent conditionally and refused, never applied", async () => {
	const fixture = createFixture();
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => fixture.context(owner),
		onInternalError: () => {},
	});
	const paths: string[] = [];
	const client = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: (input, init) => {
			paths.push(input.slice(input.lastIndexOf("/") + 1));
			return handler(new Request(input, init));
		},
	});
	// Deliberately malformed: a present `undefined` precondition, as plain JavaScript or a caller
	// without exactOptionalPropertyTypes can send it.
	const command = {
		kind: "grantRole",
		resource: project2,
		subject: invitee,
		role: "viewer",
		idempotencyKey: "k-undefined",
		expectedSharingRevision: undefined,
	} as const;
	const failure = await client
		// @ts-expect-error The public type rejects `expectedSharingRevision: undefined`.
		.execute(command)
		.catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(SharingHttpError);
	expect(failure).toMatchObject({ status: 400, code: "INVALID_REQUEST" });
	expect(paths).toEqual(["sharing.executeIfUnchanged"]);
	const described = await fixture.sharing
		.forTenant(fixture.context(owner))
		.describeAccess({ resource: project2 });
	expect(described.ok && described.access.members).toEqual([]);
});
