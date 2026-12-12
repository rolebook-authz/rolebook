/**
 * The delegated executor-to-pool check on a `@rolebook/sharing-postgres` without the internal
 * predicate (a release before 1.2.0): simulated by replacing
 * `@rolebook/sharing-postgres/internal/executor-identity` with a module whose predicate is missing
 * or answers otherwise. Without `delegated` a kit builds; with it the factory refuses while building
 * the kit, before any SQL. The real module is restored after the file.
 */
import { afterAll, describe, expect, mock, test } from "bun:test";
import {
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createHmacInvitationTokens,
} from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import * as real from "@rolebook/sharing-postgres/internal/executor-identity";
import { createBetterAuthSharing, RolebookConfigurationError } from "../src/index.js";
import { INVITATION_KEY, LISTING_KEY, policy, postgresDescriptor, resources } from "./harness.js";

const ENTRY = "@rolebook/sharing-postgres/internal/executor-identity";
const original = { ...real };

afterAll(() => {
	mock.module(ENTRY, () => original);
});

let connects = 0;
const pool = {
	connect: async () => {
		connects += 1;
		throw new Error("no connection expected");
	},
};

const delegated = {
	operations: ["check"],
	resourceType: "project",
	model: createDelegationGrantModel({
		delegableOperations: [{ profile: "check", permission: "project:read" }],
	}),
	registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
	receivingAudience: "svc",
	resolveAnchor: async () => undefined,
};

function build(withDelegated: boolean) {
	return createBetterAuthSharing({
		storage: {
			dialect: "postgres",
			pool: pool as never,
			executor: createPgExecutor(pool as never) as never,
			policyStore: { tablePrefix: "unit_pol", schema: "app" },
		},
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor("app", "unit") },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		...(withDelegated ? { delegated: delegated as never } : {}),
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

const NEEDS_1_2 = "delegated operations need @rolebook/sharing-postgres 1.2.0 or later";

describe("delegated operations need the executor-to-pool predicate", () => {
	test("with the predicate, the matching pair builds a delegated kit", async () => {
		const kit = await build(true);
		expect(kit.delegated?.operations).toEqual(["check"]);
	});

	test("without the predicate, a kit without delegated builds and one with it is refused", async () => {
		// Bun merges a module mock into an already-loaded module's exports, so the missing export is
		// an explicit `undefined` (the factory reads it as a property, as it would a missing one).
		mock.module(ENTRY, () => ({ ...original, isPgExecutorForPool: undefined }));
		const kit = await build(false);
		expect(kit.migrations.compile()).toContain('"app"."unit_pol_policy_version"');
		const error = await refusal(build(true));
		expect(error.code).toBe("INVALID_OPTIONS");
		expect(error.message).toContain(NEEDS_1_2);
		mock.module(ENTRY, () => original);
		expect((await build(true)).delegated?.operations).toEqual(["check"]);
	});

	test("an executor the predicate does not tie to the pool is refused", async () => {
		const seen: unknown[][] = [];
		mock.module(ENTRY, () => ({
			...original,
			isPgExecutorForPool: (...args: unknown[]) => {
				seen.push(args);
				return false;
			},
		}));
		try {
			const error = await refusal(build(true));
			expect(error.code).toBe("INVALID_OPTIONS");
			expect(error.message).toContain("createPgExecutor(pool) returns for storage.pool");
			// Asked once, about the pool the kit was given.
			expect(seen.length).toBe(1);
			expect(seen[0]?.[1]).toBe(pool);
		} finally {
			mock.module(ENTRY, () => original);
		}
		expect(connects).toBe(0);
	});
});
