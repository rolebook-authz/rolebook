/**
 * The server-only dialect entries (`@rolebook/better-auth/postgres`, `/sqlite`): each accepts only
 * its own storage dialect at run time too, returns the kit `createBetterAuthSharing()` builds (the
 * plugin accepts it), and its adapters are the backend's own (transaction-bound lifecycle present).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { RolebookConfigurationError, rolebook } from "../src/index.js";
import { createPostgresBetterAuthSharing } from "../src/postgres.js";
import { createSqliteBetterAuthSharing } from "../src/sqlite.js";
import {
	cleanupAll,
	fileDatabase,
	INVITATION_KEY,
	LISTING_KEY,
	onCleanup,
	policy,
	postgresDescriptor,
	resources,
	sqliteDescriptor,
} from "./harness.js";

afterAll(cleanupAll);

const failingExecutor = {
	query: async () => {
		throw new Error("no database contact expected");
	},
	transaction: async () => {
		throw new Error("no database contact expected");
	},
};

const shared = {
	definition: { policy, resources },
	invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
	listingCursorKey: LISTING_KEY,
};

async function refusal(promise: Promise<unknown>): Promise<RolebookConfigurationError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof RolebookConfigurationError) return error;
		throw error;
	}
	throw new Error("expected a configuration refusal");
}

describe("dialect entries", () => {
	test("the PostgreSQL entry builds a PostgreSQL kit and refuses SQLite storage", async () => {
		const kit = await createPostgresBetterAuthSharing({
			...shared,
			storage: { dialect: "postgres", pool: {}, executor: failingExecutor as never },
			descriptors: { project: postgresDescriptor("app", "entry") },
		});
		expect(kit.dialect).toBe("postgres");
		expect(typeof kit.adapters.project.withLifecycleTransaction).toBe("function");
		expect(typeof kit.adapters.project.initializeResourceInTransaction).toBe("function");
		expect(rolebook(kit).id).toBe("rolebook");
		const { database } = fileDatabase();
		const wrong = await refusal(
			createPostgresBetterAuthSharing({
				...shared,
				storage: { dialect: "sqlite", database } as never,
				descriptors: { project: postgresDescriptor("app", "entry") },
			}),
		);
		expect(wrong.code).toBe("INVALID_OPTIONS");
	});

	test("the SQLite entry builds a SQLite kit and refuses PostgreSQL storage", async () => {
		const { database } = fileDatabase();
		const kit = await createSqliteBetterAuthSharing({
			...shared,
			storage: { dialect: "sqlite", database },
			descriptors: { project: sqliteDescriptor() },
		});
		onCleanup(() => kit.close());
		expect(kit.dialect).toBe("sqlite");
		expect(typeof kit.adapters.project.withLifecycleTransaction).toBe("function");
		expect(typeof kit.adapters.project.initializeResourceInTransaction).toBe("function");
		expect(rolebook(kit).id).toBe("rolebook");
		const wrong = await refusal(
			createSqliteBetterAuthSharing({
				...shared,
				storage: { dialect: "postgres", pool: {}, executor: failingExecutor } as never,
				descriptors: { project: sqliteDescriptor() },
			}),
		);
		expect(wrong.code).toBe("INVALID_OPTIONS");
	});
});
