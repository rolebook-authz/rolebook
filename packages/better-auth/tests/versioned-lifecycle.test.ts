/**
 * The versioned (PostgreSQL policy store) kit's private lifecycle, without a database:
 * construction, registration and every pre-init public
 * surface run no SQL; `apply()` is the only transition; concurrent applies share one attempt; a
 * failed attempt returns to pending; a close is terminal and wins over an in-flight apply. The
 * real-PostgreSQL bootstrap, seed and generation proofs are in `versioned-postgres.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { createDrizzleBetterAuthSharing } from "../src/drizzle.js";
import {
	createBetterAuthSharing,
	getRolebook,
	getRolebookMigrations,
	RolebookConfigurationError,
	RolebookUnauthenticatedError,
	rolebook,
} from "../src/index.js";
import { createPrismaBetterAuthSharing } from "../src/prisma.js";
import { INVITATION_KEY, LISTING_KEY, policy, postgresDescriptor, resources } from "./harness.js";

const PENDING = "Rolebook migrations must be applied before versioned sharing is used";

/** An executor that records every call and answers according to `mode`. */
function fakeExecutor() {
	const calls: string[] = [];
	let mode: "fail" | "block" = "fail";
	let release: (() => void) | undefined;
	const gate = () =>
		new Promise<void>((resolve) => {
			release = resolve;
		});
	const answer = async (sql: string) => {
		calls.push(sql);
		if (mode === "block") await gate();
		throw new Error("database unavailable");
	};
	return {
		calls,
		block() {
			mode = "block";
		},
		release() {
			release?.();
		},
		executor: {
			query: (sql: string) => answer(sql),
			transaction: (_options: unknown, _operation: unknown) => answer("BEGIN"),
		},
	};
}

async function versionedKit() {
	const fake = fakeExecutor();
	const kit = await createBetterAuthSharing({
		storage: {
			dialect: "postgres",
			pool: {},
			executor: fake.executor as never,
			policyStore: { tablePrefix: "unit_pol" },
		},
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor("app", "unit") },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
	});
	return { kit, fake };
}

function configurationCode(read: () => unknown): string | undefined {
	try {
		read();
	} catch (error) {
		if (error instanceof RolebookConfigurationError) return error.code;
		throw error;
	}
	return undefined;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

/**
 * A structural auth whose session endpoint is the plugin's own, so its answer is sealed to the call
 * as Better Auth's would be. Without a session store Better Auth reads the session the context holds.
 */
function authWith(plugin: unknown, session: { actor: string; tenant: string } | null) {
	const { endpoints } = plugin as {
		readonly endpoints?: { rolebookSession(input: object): Promise<unknown> };
	};
	const held = session && {
		session: { userId: session.actor, activeOrganizationId: session.tenant },
		user: { id: session.actor },
	};
	return {
		options: { plugins: [plugin] },
		api: {
			rolebookSession: async (input: object) =>
				endpoints?.rolebookSession({ ...input, context: { options: {}, session: held } }),
		},
	};
}

const SESSION = { actor: "alice", tenant: "acme" };

describe("versioned kit before apply()", () => {
	test("construction, registration and every pre-init surface run no SQL", async () => {
		const { kit, fake } = await versionedKit();
		const plugin = rolebook(kit);
		const auth = authWith(plugin, SESSION);
		// The migration plan, with the policy-store steps, is available from the pending kit.
		const plan = getRolebookMigrations(auth);
		expect(plan.steps).toBe(kit.migrations.steps);
		expect(plan.compile()).toBe(kit.migrations.compile());
		// apply() awaits Better Auth's initialization first: a rejected one runs no SQL.
		const refused = new RolebookConfigurationError("IDENTITY_SCHEMA_MISMATCH", "init refused");
		const failing = Promise.reject(refused);
		failing.catch(() => {});
		expect(await rejection(getRolebookMigrations({ ...auth, $context: failing }).apply())).toBe(
			refused,
		);
		// A structural instance without $context on a Kysely kit gets the kit's own plan, as in 1.x;
		// a $context that is not thenable is refused.
		expect(plan).toBe(kit.migrations);
		expect(
			await rejection(getRolebookMigrations({ ...auth, $context: {} as never }).apply()),
		).toBeInstanceOf(TypeError);
		// A second Better Auth instance on the same kit awaits its own initialization: it does not
		// join an apply() of the first that is still waiting on the first's.
		const waiting = getRolebookMigrations({ ...auth, $context: new Promise<never>(() => {}) });
		void waiting.apply();
		const second = new RolebookConfigurationError("ADAPTER_UNSUPPORTED", "second refused");
		const secondContext = Promise.reject(second);
		secondContext.catch(() => {});
		expect(
			await rejection(getRolebookMigrations({ ...auth, $context: secondContext }).apply()),
		).toBe(second);
		expect(plan.compile()).toContain("unit_pol_policy_version");
		expect(plan.compile()).toContain("unit_rolebook_member");
		// Sharing, core and the policy label refuse with the typed, exact pending error.
		for (const read of [() => kit.sharing, () => kit.core, () => kit.policyLabel()])
			expect(configurationCode(read)).toBe("MIGRATIONS_PENDING");
		try {
			kit.policyLabel();
		} catch (error) {
			expect((error as Error).message).toBe(`MIGRATIONS_PENDING: ${PENDING}`);
		}
		expect(await kit.ready()).toBe(false);
		// The server helper: the session first, then the pending refusal, before any Sharing call.
		expect(
			await rejection(getRolebook(authWith(plugin, null)).forRequest(new Headers())),
		).toBeInstanceOf(RolebookUnauthenticatedError);
		const pending = await rejection(getRolebook(auth).forRequest(new Headers()));
		expect(pending).toBeInstanceOf(RolebookConfigurationError);
		expect((pending as RolebookConfigurationError).code).toBe("MIGRATIONS_PENDING");
		expect(fake.calls).toEqual([]);
	});

	test("concurrent applies share one attempt; a failure returns to pending and may be retried", async () => {
		const { kit, fake } = await versionedKit();
		const first = kit.migrations.apply();
		const second = kit.migrations.apply();
		expect(second).toBe(first);
		const error = await rejection(first);
		expect((error as Error).message).toContain("database unavailable");
		const attempted = fake.calls.length;
		expect(attempted).toBeGreaterThan(0);
		expect(configurationCode(() => kit.sharing)).toBe("MIGRATIONS_PENDING");
		expect(await kit.ready()).toBe(false);
		// A later explicit apply runs again (and fails again here): no state was published.
		await rejection(kit.migrations.apply());
		expect(fake.calls.length).toBeGreaterThan(attempted);
		expect(configurationCode(() => kit.core)).toBe("MIGRATIONS_PENDING");
	});

	test("close is terminal: an in-flight apply cannot publish and later applies run no SQL", async () => {
		const { kit, fake } = await versionedKit();
		fake.block();
		const inFlight = kit.migrations.apply();
		await Promise.resolve();
		await kit.close();
		fake.release();
		const error = await rejection(inFlight);
		expect(error).toBeInstanceOf(RolebookConfigurationError);
		expect((error as RolebookConfigurationError).code).toBe("KIT_CLOSED");
		for (const read of [() => kit.sharing, () => kit.core, () => kit.policyLabel()])
			expect(configurationCode(read)).toBe("KIT_CLOSED");
		const before = fake.calls.length;
		const later = await rejection(kit.migrations.apply());
		expect((later as RolebookConfigurationError).code).toBe("KIT_CLOSED");
		expect(fake.calls.length).toBe(before);
		expect(await kit.ready()).toBe(false);
		const closed = await rejection(
			getRolebook(authWith(rolebook(kit), SESSION)).forRequest(new Headers()),
		);
		expect((closed as RolebookConfigurationError).code).toBe("KIT_CLOSED");
	});

	test("storage.policyStore is read once without delegated (a getter runs once, as in 1.1.0), and every use names one store", async () => {
		const build = (policyStore: object, storage: Record<string, unknown> = {}) =>
			createBetterAuthSharing({
				storage: {
					dialect: "postgres",
					pool: {},
					executor: fakeExecutor().executor as never,
					policyStore: policyStore as never,
					...storage,
				},
				definition: { policy, resources },
				descriptors: { project: postgresDescriptor("app", "unit") },
				invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
				listingCursorKey: LISTING_KEY,
			});
		const plans = (kit: Awaited<ReturnType<typeof build>>) =>
			[
				kit.migrations.compile(),
				...kit.migrations.rollback({ dropAudit: true }).map((step) => step.sql),
			].join("\n");
		// A getter that answers schema "first" once and "second" afterwards: read once, so the store,
		// the fence, the migrations and the rollback all name "first".
		let reads = 0;
		const changing = {
			tablePrefix: "unit_pol",
			get schema() {
				reads += 1;
				return reads === 1 ? "first" : "second";
			},
		};
		expect(plans(await build(changing))).not.toContain('"second"');
		expect(reads).toBe(1);
		reads = 0;
		const prefix = {
			schema: "first",
			get tablePrefix() {
				reads += 1;
				return reads === 1 ? "unit_pol" : "other_pol";
			},
		};
		const prefixed = plans(await build(prefix));
		expect(prefixed).toContain('"first"."unit_pol_policy_version"');
		expect(prefixed).not.toContain("other_pol");
		expect(reads).toBe(1);
		// Inherited fields are read as 1.1.0 read them.
		expect(
			plans(await build(Object.create({ schema: "first", tablePrefix: "unit_pol" }))),
		).toContain('"first"."unit_pol_policy_version"');
		// storage.policyStore itself as a getter: read once.
		reads = 0;
		const storage = {
			get policyStore() {
				reads += 1;
				return { tablePrefix: "unit_pol", schema: reads === 1 ? "first" : "second" };
			},
		};
		const outer = await createBetterAuthSharing({
			storage: Object.defineProperties(
				{ dialect: "postgres", pool: {}, executor: fakeExecutor().executor },
				Object.getOwnPropertyDescriptors(storage),
			) as never,
			definition: { policy, resources },
			descriptors: { project: postgresDescriptor("app", "unit") },
			invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
			listingCursorKey: LISTING_KEY,
		});
		expect(reads).toBe(1);
		expect(plans(outer)).not.toContain('"second"');
		// A proxy that answers a different schema on every read is read once.
		let inspections = 0;
		const proxy = new Proxy(
			{ tablePrefix: "unit_pol", schema: "first" },
			{
				get(target, key, receiver) {
					if (key !== "schema") return Reflect.get(target, key, receiver);
					inspections += 1;
					return inspections === 1 ? "first" : "second";
				},
			},
		);
		const sql = plans(await build(proxy));
		expect(inspections).toBe(1);
		expect(sql).toContain('"first"."unit_pol_policy_version"');
		expect(sql).not.toContain('"second"');
	});

	test("rollback keeps the whole policy family unless dropAudit is set", async () => {
		const { kit, fake } = await versionedKit();
		const policyStep = (steps: readonly { readonly name: string }[]) =>
			steps.filter((step) => step.name.startsWith("policy-store:"));
		// The policy family holds the policy and custom-role audit history: kept by default.
		const kept = kit.migrations.rollback();
		expect(policyStep(kept)).toEqual([]);
		expect(kept.some((step) => step.sql.includes("unit_pol_"))).toBe(false);
		expect(policyStep(kit.migrations.rollback({ dropAudit: false }))).toEqual([]);
		// With dropAudit the family goes, in one step that names its data loss.
		const dropped = policyStep(kit.migrations.rollback({ dropAudit: true }));
		expect(dropped.map((step) => step.name)).toEqual(["policy-store:unit_pol:rollback"]);
		expect((dropped[0] as { readonly dataLoss?: string }).dataLoss).toMatch(/audit history/);
		expect(fake.calls).toEqual([]);
	});

	test("the Drizzle and Prisma factories capture storage.policyStore as a Kysely kit without delegated does", async () => {
		// No binding is needed: the policy store is captured before the binding is examined, so a
		// well-formed policy store reaches the binding refusal.
		for (const factory of [createDrizzleBetterAuthSharing, createPrismaBetterAuthSharing]) {
			const build = (storage: object) =>
				factory({
					storage: storage as never,
					definition: { policy, resources },
					descriptors: { project: postgresDescriptor("app", "unit") },
					invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
					listingCursorKey: LISTING_KEY,
				} as never);
			const code = async (storage: object) =>
				((await rejection(build(storage))) as RolebookConfigurationError).code;
			let reads = 0;
			const inner = {
				tablePrefix: "unit_pol",
				get schema() {
					reads += 1;
					return "first";
				},
			};
			const outer = Object.defineProperty({ pool: {}, authBinding: {} }, "policyStore", {
				enumerable: true,
				get() {
					reads += 1;
					return { tablePrefix: "unit_pol", schema: "first" };
				},
			});
			const inherited = Object.assign(
				Object.create({ policyStore: { tablePrefix: "unit_pol", schema: "first" } }),
				{ pool: {}, authBinding: {} },
			);
			for (const storage of [
				{ pool: {}, authBinding: {}, policyStore: inner },
				{ pool: {}, authBinding: {}, policyStore: Object.create({ schema: "first" }) },
				outer,
				inherited,
			])
				expect(await code(storage)).toBe("ADAPTER_UNSUPPORTED");
			// Each getter ran once.
			expect(reads).toBe(2);
			// A malformed policy store is refused first.
			expect(await code({ pool: {}, authBinding: {}, policyStore: { tablePrefix: 1 } })).toBe(
				"INVALID_OPTIONS",
			);
			// A proxy is read once, by the factory: the binding refusal comes after it.
			let inspections = 0;
			const proxy = new Proxy(
				{ tablePrefix: "unit_pol", schema: "first" },
				{
					get(target, key, receiver) {
						if (key === "schema") inspections += 1;
						return Reflect.get(target, key, receiver);
					},
				},
			);
			expect(await code({ pool: {}, authBinding: {}, policyStore: proxy })).toBe(
				"ADAPTER_UNSUPPORTED",
			);
			expect(inspections).toBe(1);
		}
	});

	test("a static kit is unchanged, and a forged kit is still refused", async () => {
		const fake = fakeExecutor();
		const kit = await createBetterAuthSharing({
			storage: { dialect: "postgres", pool: {}, executor: fake.executor as never },
			definition: { policy, resources },
			descriptors: { project: postgresDescriptor("app", "unit") },
			invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
			listingCursorKey: LISTING_KEY,
		});
		expect(typeof kit.sharing.forTenant).toBe("function");
		expect(typeof kit.core.run).toBe("function");
		expect(kit.policyLabel()).toBe(`static:${policy.version}`);
		expect(fake.calls).toEqual([]);
		expect(configurationCode(() => rolebook({ ...kit }))).toBe("FOREIGN_KIT");
		expect(
			configurationCode(() =>
				getRolebookMigrations(authWith({ id: "rolebook", options: { kit: { ...kit } } }, null)),
			),
		).toBe("FOREIGN_KIT");
	});
});
