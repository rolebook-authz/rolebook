/**
 * The plugin on a Sharing release without the audience-bound cleanup entry (Sharing 1.x): simulated
 * by replacing `@rolebook/sharing/internal/delegation` with a copy that lacks
 * `revokeDelegationGrantOfAnyAudience`. Without `delegated` a kit builds as on Sharing 2; with it the
 * factory refuses while building the kit, and never falls back to the audience-unbound
 * `service.revoke`. The real module is restored after the file.
 */
import { afterAll, describe, expect, mock, test } from "bun:test";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import * as real from "@rolebook/sharing/internal/delegation";
import { createDrizzleBetterAuthSharing } from "../src/drizzle.js";
import { createBetterAuthSharing, RolebookConfigurationError } from "../src/index.js";
import { createPrismaBetterAuthSharing } from "../src/prisma.js";
import { INVITATION_KEY, LISTING_KEY, policy, postgresDescriptor, resources } from "./harness.js";

const ENTRY = "@rolebook/sharing/internal/delegation";
const original = { ...real };
// Bun merges a module mock into an already-loaded module's exports, so the missing export is an
// explicit `undefined` (the factory reads it as a property, as it would a missing one).
const sharing1 = { ...original, revokeDelegationGrantOfAnyAudience: undefined };

afterAll(() => {
	mock.module(ENTRY, () => original);
});

const executor = {
	query: async () => {
		throw new Error("no SQL expected");
	},
	transaction: async () => {
		throw new Error("no SQL expected");
	},
};

function build(delegated?: object) {
	return createBetterAuthSharing({
		storage: {
			dialect: "postgres",
			pool: {},
			executor: executor as never,
			policyStore: { tablePrefix: "unit_pol", schema: "app" },
		},
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor("app", "unit") },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		...(delegated === undefined ? {} : { delegated: delegated as never }),
	});
}

async function refusal(promise: Promise<unknown>): Promise<RolebookConfigurationError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof RolebookConfigurationError) return error;
		throw error;
	}
	throw new Error("expected a refusal");
}

const DELEGATED = { operations: ["check"], resourceType: "project", receivingAudience: "svc" };
const NEEDS_SHARING_2 = "delegated operations need @rolebook/sharing 2.0.0 or later";

describe("delegated operations on a Sharing release without the audience-bound cleanup", () => {
	test("with Sharing 2 the same options get past the version check", async () => {
		const error = await refusal(build(DELEGATED));
		expect(error.code).toBe("INVALID_OPTIONS");
		expect(error.message).not.toContain(NEEDS_SHARING_2);
	});

	test("without the entry, a kit without delegated builds and one with it is refused", async () => {
		mock.module(ENTRY, () => sharing1);
		const kit = await build();
		expect(kit.migrations.compile()).toContain('"app"."unit_pol_policy_version"');
		const error = await refusal(build(DELEGATED));
		expect(error.code).toBe("INVALID_OPTIONS");
		expect(error.message).toContain(NEEDS_SHARING_2);
		mock.module(ENTRY, () => original);
		expect((await refusal(build(DELEGATED))).message).not.toContain(NEEDS_SHARING_2);
	});
});

describe("the ORM factories refuse delegated before anything else", () => {
	test("a Drizzle or Prisma caller is told delegation is unsupported there, never to upgrade Sharing", async () => {
		// On a Sharing without the audience-bound cleanup, and with no binding at all: the refusal
		// comes before the binding is examined, Prisma's admission, executor construction and the
		// Sharing-version probe, and connects nothing.
		mock.module(ENTRY, () => sharing1);
		try {
			for (const [factory, orm] of [
				[createDrizzleBetterAuthSharing, "Drizzle"],
				[createPrismaBetterAuthSharing, "Prisma"],
			] as const) {
				let connects = 0;
				const pool = {
					connect: async () => {
						connects += 1;
						throw new Error("no connection expected");
					},
				};
				const error = await refusal(
					factory({
						storage: { pool, authBinding: {} } as never,
						definition: { policy, resources },
						descriptors: { project: postgresDescriptor("app", "unit") },
						invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
						listingCursorKey: LISTING_KEY,
						delegated: DELEGATED,
					} as never),
				);
				expect(error.code).toBe("INVALID_OPTIONS");
				expect(error.message).toContain("PostgreSQL-only for now");
				expect(error.message).toContain(`not with a ${orm} auth binding`);
				expect(error.message).not.toContain(NEEDS_SHARING_2);
				expect(connects).toBe(0);
			}
		} finally {
			mock.module(ENTRY, () => original);
		}
	});
	test("an own non-enumerable, accessor or inherited delegated is refused for the ORM reason, without invoking a getter", async () => {
		let invoked = 0;
		const base = () => ({
			storage: { pool: { connect: async () => undefined }, authBinding: {} },
			definition: { policy, resources },
			descriptors: { project: postgresDescriptor("app", "unit") },
			invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
			listingCursorKey: LISTING_KEY,
		});
		const shapes: Record<string, () => object> = {
			"own non-enumerable": () =>
				Object.defineProperty(base(), "delegated", { value: DELEGATED, enumerable: false }),
			"own accessor": () =>
				Object.defineProperty(base(), "delegated", {
					get() {
						invoked += 1;
						return DELEGATED;
					},
					enumerable: true,
				}),
			"own accessor answering undefined": () =>
				Object.defineProperty(base(), "delegated", {
					get() {
						invoked += 1;
						return undefined;
					},
					enumerable: true,
				}),
			inherited: () => Object.assign(Object.create({ delegated: DELEGATED }), base()),
		};
		for (const [factory, orm] of [
			[createDrizzleBetterAuthSharing, "Drizzle"],
			[createPrismaBetterAuthSharing, "Prisma"],
		] as const) {
			for (const [shape, make] of Object.entries(shapes)) {
				const error = await refusal(factory(make() as never));
				expect(`${shape}: ${error.code}`).toBe(`${shape}: INVALID_OPTIONS`);
				expect(error.message).toContain(`not with a ${orm} auth binding`);
			}
			// An own `delegated: undefined` is no delegation: the next refusal is the binding's.
			const absent = await refusal(factory({ ...base(), delegated: undefined } as never));
			expect(absent.code).toBe("ADAPTER_UNSUPPORTED");
		}
		expect(invoked).toBe(0);
	});
});
