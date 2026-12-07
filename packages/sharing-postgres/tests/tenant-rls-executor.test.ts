import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
	createSharing,
	defineShareableResource,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	type CreatePgExecutorOptions,
	createPgExecutor as createPgExecutorFromIndex,
	createPostgresLocalIdentityProjection,
	createPostgresSharingAdapter,
	createPostgresSharingStack,
	type PgTenantRlsContext,
	planPostgresSharingStackMigrations,
} from "../src/index.js";
import {
	createPgExecutor,
	isCheckedPgExecutor,
	openPgReadPageLease,
	type PgPoolConnection,
	READ_PAGE_BOUNDS_SQL,
	runOutboxClaimTransaction,
} from "../src/pg-executor.js";
import { openSerializableTransaction } from "../src/sql.js";

const BEGIN = "BEGIN ISOLATION LEVEL SERIALIZABLE";
const BEGIN_READ = "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY";
const SET_EMPTY = `SET LOCAL "app"."tenant_id" = ''`;

function pool(
	options: { hold?: (sql: string) => Promise<void> | undefined; events?: EventEmitter } = {},
) {
	const statements: string[] = [];
	const released: (Error | boolean | undefined)[] = [];
	const client: PgPoolConnection = {
		...(options.events
			? {
					on: options.events.on.bind(options.events),
					removeListener: options.events.removeListener.bind(options.events),
				}
			: {}),
		async query(sql) {
			statements.push(sql);
			await options.hold?.(sql);
			if (sql === "SHOW transaction_isolation")
				return { rows: [{ transaction_isolation: "serializable" }], rowCount: 1 };
			if (sql === "SHOW transaction_read_only")
				return { rows: [{ transaction_read_only: "on" }], rowCount: 1 };
			if (sql === "COMMIT") return { rows: [], rowCount: null, command: "COMMIT" };
			return { rows: [{ value: 1 }], rowCount: 1 };
		},
		release(error) {
			released.push(error);
		},
	};
	return {
		source: {
			async connect() {
				return client;
			},
		},
		statements,
		released,
		/** Statements without the read-page bound prefix. */
		sql: () => statements.filter((sql) => sql !== READ_PAGE_BOUNDS_SQL),
	};
}

function tenantOptions(getTenantId: () => string | undefined, setting = "app.tenant_id") {
	return { tenantRlsContext: { setting, getTenantId } } satisfies CreatePgExecutorOptions;
}

const leaseOf = (executor: ReturnType<typeof createPgExecutor>) => {
	const lease = openPgReadPageLease(executor, { remainingMs: () => 1_000 });
	if (!lease) throw new Error("lease");
	return lease;
};

describe("tenant RLS context construction", () => {
	const valid = { setting: "app.tenant_id", getTenantId: () => undefined };
	test("the index exports the executor and option types", () => {
		const context: PgTenantRlsContext = valid;
		expect(createPgExecutorFromIndex).toBe(createPgExecutor);
		expect(() =>
			createPgExecutorFromIndex(pool().source, { tenantRlsContext: context }),
		).not.toThrow();
	});

	test("absent options and an absent context keep the plain executor", async () => {
		for (const options of [undefined, {}, { tenantRlsContext: undefined }] as const) {
			const p = pool();
			const executor = createPgExecutor(p.source, options as CreatePgExecutorOptions | undefined);
			await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await tx.query("SELECT 1");
			});
			expect(p.statements).toEqual([BEGIN, "SHOW transaction_isolation", "SELECT 1", "COMMIT"]);
		}
	});

	test("accepts valid settings, including a null-prototype context", () => {
		for (const setting of [
			"app.tenant_id",
			"a.b",
			`x${"a".repeat(30)}.y${"b".repeat(30)}`,
			"my_app.t1",
		])
			expect(() =>
				createPgExecutor(
					pool().source,
					tenantOptions(() => "t", setting),
				),
			).not.toThrow();
		const context = Object.assign(Object.create(null), valid);
		const options = Object.assign(Object.create(null), { tenantRlsContext: context });
		expect(() => createPgExecutor(pool().source, options)).not.toThrow();
	});

	test("refuses invalid and reserved settings", () => {
		for (const setting of [
			"tenant_id",
			"App.tenant_id",
			"app.Tenant",
			"1app.tenant",
			"app.1tenant",
			"app.tenant.id",
			"app..tenant",
			"_app.tenant",
			`a${"a".repeat(31)}.tenant`,
			`app.t${"a".repeat(31)}`,
			'app.tenant"; RESET ALL; --',
			"app.tenant id",
			"app.tenant-id",
			"pg.tenant",
			"rolebook.tenant",
			"plpgsql.tenant",
			"",
			42,
			undefined,
			null,
			new String("app.tenant_id"),
		])
			expect(() =>
				createPgExecutor(pool().source, {
					tenantRlsContext: { setting, getTenantId: () => undefined } as never,
				}),
			).toThrow(TypeError);
	});

	test("refuses a non-function getTenantId", () => {
		for (const getTenantId of [undefined, null, "tenant", {}, 1])
			expect(() =>
				createPgExecutor(pool().source, {
					tenantRlsContext: { setting: "app.tenant_id", getTenantId } as never,
				}),
			).toThrow("getTenantId must be a function");
	});

	test("refuses descriptor tricks, unknown keys and non-plain values", () => {
		const accessorContext = {
			setting: "app.tenant_id",
			get getTenantId() {
				return () => "t";
			},
		};
		const accessorOptions = {
			get tenantRlsContext() {
				return valid;
			},
		};
		const hiddenContext = Object.defineProperty({ setting: "app.tenant_id" }, "getTenantId", {
			value: () => "t",
			enumerable: false,
		});
		const inheritedContext = Object.assign(Object.create({ getTenantId: () => "t" }), {
			setting: "app.tenant_id",
		});
		const inheritedOptions = Object.create({ tenantRlsContext: valid });
		class Context {
			setting = "app.tenant_id";
			getTenantId = () => "t";
		}
		const symbolContext = { ...valid, [Symbol("extra")]: 1 };
		const invalidOptions: unknown[] = [
			null,
			"options",
			1,
			[],
			[valid],
			new Proxy({ tenantRlsContext: valid }, {}),
			{ tenantRlsContext: valid, extra: true },
			{ tenantContext: valid },
			{ ["__proto__"]: valid },
			accessorOptions,
			inheritedOptions,
			{ tenantRlsContext: null },
			{ tenantRlsContext: "app.tenant_id" },
			{ tenantRlsContext: [] },
			{ tenantRlsContext: new Proxy(valid, {}) },
			{ tenantRlsContext: { ...valid, extra: 1 } },
			{ tenantRlsContext: { setting: "app.tenant_id" } },
			{ tenantRlsContext: { getTenantId: () => "t" } },
			{ tenantRlsContext: accessorContext },
			{ tenantRlsContext: hiddenContext },
			{ tenantRlsContext: inheritedContext },
			{ tenantRlsContext: new Context() },
			{ tenantRlsContext: symbolContext },
		];
		for (const options of invalidOptions)
			expect(() => createPgExecutor(pool().source, options as never)).toThrow(TypeError);
	});

	test("an accessor stays refused when Object.prototype.value is polluted", () => {
		const accessorContext = {
			setting: "app.tenant_id",
			get getTenantId() {
				return () => "t";
			},
		};
		const accessorOptions = {
			get tenantRlsContext() {
				return valid;
			},
		};
		Object.defineProperty(Object.prototype, "value", {
			value: () => "polluted",
			configurable: true,
			writable: true,
		});
		try {
			for (const options of [accessorOptions, { tenantRlsContext: accessorContext }])
				expect(() => createPgExecutor(pool().source, options as never)).toThrow(TypeError);
		} finally {
			delete (Object.prototype as { value?: unknown }).value;
		}
		expect(Object.hasOwn(Object.prototype, "value")).toBe(false);
	});

	test("captures options once: later mutation cannot change the setting or provider", async () => {
		const context = { setting: "app.tenant_id", getTenantId: (): string | undefined => "a" };
		const options = { tenantRlsContext: context };
		const p = pool();
		const executor = createPgExecutor(p.source, options);
		(context as { setting: string }).setting = "pg.tenant";
		context.getTenantId = () => "b";
		(options as { tenantRlsContext: unknown }).tenantRlsContext = undefined;
		await executor.transaction({ isolationLevel: "serializable" }, async () => undefined);
		expect(p.statements).toContain(`SET LOCAL "app"."tenant_id" = E'a'`);
	});
});

describe("executor transaction tenant setting", () => {
	test("orders BEGIN, isolation check, SET LOCAL, then caller SQL and preserves the first snapshot", async () => {
		const p = pool();
		const executor = createPgExecutor(
			p.source,
			tenantOptions(() => "tenant-a"),
		);
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await tx.query("SET TRANSACTION NOT DEFERRABLE");
			await tx.query("SELECT 1");
		});
		expect(p.statements).toEqual([
			BEGIN,
			"SHOW transaction_isolation",
			`SET LOCAL "app"."tenant_id" = E'tenant-a'`,
			"SET TRANSACTION NOT DEFERRABLE",
			"SELECT 1",
			"COMMIT",
		]);
		expect(p.released).toEqual([false]);
	});

	test("undefined issues the empty-string deny sentinel on every transaction", async () => {
		let tenant: string | undefined;
		const p = pool();
		const executor = createPgExecutor(
			p.source,
			tenantOptions(() => tenant),
		);
		await executor.transaction({ isolationLevel: "serializable" }, async () => undefined);
		tenant = "t2";
		await executor.transaction({ isolationLevel: "serializable" }, async () => undefined);
		tenant = undefined;
		await executor.transaction({ isolationLevel: "serializable" }, async () => undefined);
		expect(p.statements.filter((sql) => sql.startsWith("SET LOCAL"))).toEqual([
			SET_EMPTY,
			`SET LOCAL "app"."tenant_id" = E't2'`,
			SET_EMPTY,
		]);
	});

	test("escapes quotes and backslashes and keeps well-formed Unicode", async () => {
		const cases: [string, string][] = [
			["o'reilly", "E'o''reilly'"],
			["a\\b", "E'a\\\\b'"],
			["\\'; RESET ALL; --", "E'\\\\''; RESET ALL; --'"],
			["Tenant-A", "E'Tenant-A'"],
			["租户😀", "E'租户😀'"],
			["x".repeat(128), `E'${"x".repeat(128)}'`],
		];
		for (const [tenant, literal] of cases) {
			const p = pool();
			const executor = createPgExecutor(
				p.source,
				tenantOptions(() => tenant, "my_app.tenant"),
			);
			await executor.transaction({ isolationLevel: "serializable" }, async () => undefined);
			expect(p.statements[2]).toBe(`SET LOCAL "my_app"."tenant" = ${literal}`);
		}
	});

	test("an invalid or throwing provider rolls back, discards the connection, and runs no caller SQL", async () => {
		const failure = new Error("context lookup failed");
		const providers: [() => unknown, unknown][] = [
			[() => "", TypeError],
			[() => "x".repeat(129), TypeError],
			[() => "a\u0000b", TypeError],
			[() => "a\nb", TypeError],
			[() => "a\u001fb", TypeError],
			[() => "a\u007fb", TypeError],
			[() => "a\uD800b", TypeError],
			[() => "a\uDC00", TypeError],
			[() => "\uDE00\uD83D", TypeError],
			[() => null, TypeError],
			[() => 42, TypeError],
			[() => new String("tenant"), TypeError],
			[() => ({ toString: () => "tenant" }), TypeError],
			[
				() => {
					throw failure;
				},
				failure,
			],
		];
		for (const [provider, expected] of providers) {
			const p = pool();
			let ran = false;
			const executor = createPgExecutor(p.source, {
				tenantRlsContext: { setting: "app.tenant_id", getTenantId: provider as () => string },
			});
			const run = executor.transaction({ isolationLevel: "serializable" }, async () => {
				ran = true;
			});
			if (expected === TypeError)
				await expect(run).rejects.toThrow("Invalid tenant RLS context value");
			else await expect(run).rejects.toBe(expected as Error);
			expect(ran).toBe(false);
			expect(p.statements).toEqual([BEGIN, "SHOW transaction_isolation", "ROLLBACK"]);
			expect(p.released).toEqual([true]);
		}
	});

	test("the provider is invoked without a receiver", async () => {
		const receivers: unknown[] = [];
		const context = {
			setting: "app.tenant_id",
			getTenantId(this: unknown) {
				receivers.push(this);
				return "t";
			},
		};
		const executor = createPgExecutor(pool().source, { tenantRlsContext: context });
		await executor.transaction({ isolationLevel: "serializable" }, async () => undefined);
		expect(receivers).toEqual([undefined]);
	});

	test("a failed SET LOCAL rolls back without running the callback", async () => {
		const failure = Object.assign(new Error("set failed"), { code: "42501" });
		const p = pool({
			hold: (sql) => (sql.startsWith("SET LOCAL") ? Promise.reject(failure) : undefined),
		});
		let ran = false;
		const executor = createPgExecutor(
			p.source,
			tenantOptions(() => "t"),
		);
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, async () => {
				ran = true;
			}),
		).rejects.toBe(failure);
		expect(ran).toBe(false);
		expect(p.statements.at(-1)).toBe("ROLLBACK");
		expect(p.released).toEqual([false]);
	});

	test("a driver error during SET LOCAL is sticky and discards the connection", async () => {
		const events = new EventEmitter();
		const failure = new Error("connection lost");
		const p = pool({
			events,
			hold: async (sql) => {
				if (sql.startsWith("SET LOCAL")) events.emit("error", failure);
			},
		});
		const executor = createPgExecutor(
			p.source,
			tenantOptions(() => "t"),
		);
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, async () => undefined),
		).rejects.toBe(failure);
		expect(p.released).toEqual([true]);
	});

	test("standalone query never issues SET and never calls the provider", async () => {
		let calls = 0;
		const p = pool();
		const executor = createPgExecutor(
			p.source,
			tenantOptions(() => {
				calls++;
				return "t";
			}),
		);
		await executor.query("SELECT 1");
		expect(p.statements).toEqual(["SELECT 1"]);
		expect(calls).toBe(0);
	});

	test("runOutboxClaimTransaction switches isolation after SET LOCAL and keeps a held transaction", async () => {
		const p = pool();
		const executor = createPgExecutor(
			p.source,
			tenantOptions(() => "t"),
		);
		await runOutboxClaimTransaction(executor, async (tx) => tx.query("SELECT claim"));
		expect(p.statements).toEqual([
			BEGIN,
			"SHOW transaction_isolation",
			`SET LOCAL "app"."tenant_id" = E't'`,
			"SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
			"SELECT claim",
			"COMMIT",
		]);
		p.statements.length = 0;
		await executor.transaction({ isolationLevel: "serializable" }, (tx) =>
			runOutboxClaimTransaction(tx, async (held) => held.query("SELECT held")),
		);
		expect(p.statements).not.toContain("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
		expect(p.statements).toContain("SELECT held");
	});
});

describe("read-page lease tenant setting", () => {
	test("sets the tenant after the read-only check, bounded like every page statement", async () => {
		const p = pool();
		const lease = leaseOf(
			createPgExecutor(
				p.source,
				tenantOptions(() => "tenant-a"),
			),
		);
		const tx = await lease.begin();
		await tx.query("SELECT page");
		await lease.commit();
		await lease.settled;
		expect(p.statements).toEqual([
			BEGIN_READ,
			READ_PAGE_BOUNDS_SQL,
			"SHOW transaction_isolation",
			READ_PAGE_BOUNDS_SQL,
			"SHOW transaction_read_only",
			READ_PAGE_BOUNDS_SQL,
			`SET LOCAL "app"."tenant_id" = E'tenant-a'`,
			READ_PAGE_BOUNDS_SQL,
			"SELECT page",
			READ_PAGE_BOUNDS_SQL,
			"COMMIT",
		]);
		expect(p.released).toEqual([undefined]);
	});

	test("undefined issues the empty-string sentinel; no context sends no SET", async () => {
		const p = pool();
		const lease = leaseOf(
			createPgExecutor(
				p.source,
				tenantOptions(() => undefined),
			),
		);
		await lease.begin();
		await lease.commit();
		expect(p.sql()).toContain(SET_EMPTY);
		const plain = pool();
		const plainLease = leaseOf(createPgExecutor(plain.source));
		await plainLease.begin();
		await plainLease.commit();
		expect(plain.sql().some((sql) => sql.startsWith("SET"))).toBe(false);
	});

	test("an invalid or throwing provider fails the page, rolls back, discards and settles", async () => {
		const failure = new Error("lookup failed");
		const providers: [() => string, unknown][] = [
			[() => "a\uD800", TypeError],
			[
				() => {
					throw failure;
				},
				failure,
			],
		];
		for (const [provider, expected] of providers) {
			const p = pool();
			const lease = leaseOf(createPgExecutor(p.source, tenantOptions(provider)));
			if (expected === TypeError)
				await expect(lease.begin()).rejects.toThrow("Invalid tenant RLS context value");
			else await expect(lease.begin()).rejects.toBe(expected as Error);
			await lease.settled;
			expect(p.sql()).toEqual([
				BEGIN_READ,
				"SHOW transaction_isolation",
				"SHOW transaction_read_only",
				"ROLLBACK",
			]);
			expect(p.released).toEqual([true]);
			await expect(lease.commit()).rejects.toThrow("The read page has ended");
		}
	});

	test("a lease aborted while the read-only check is outstanding never calls the provider", async () => {
		let calls = 0;
		let lease!: ReturnType<typeof leaseOf>;
		const p = pool({
			hold: (sql) => {
				if (sql === "SHOW transaction_read_only") lease.abort();
				return undefined;
			},
		});
		lease = leaseOf(
			createPgExecutor(
				p.source,
				tenantOptions(() => {
					calls++;
					return "t";
				}),
			),
		);
		await expect(lease.begin()).rejects.toThrow("The read page has ended");
		await lease.settled;
		expect(calls).toBe(0);
		expect(p.sql().at(-1)).toBe("ROLLBACK");
		expect(p.released).toEqual([true]);
	});

	test("a provider that aborts the lease re-entrantly cannot issue SET LOCAL or leak the connection", async () => {
		for (const throws of [false, true]) {
			const failure = new Error("aborted then failed");
			const p = pool();
			const lease: ReturnType<typeof leaseOf> = leaseOf(
				createPgExecutor(
					p.source,
					tenantOptions(() => {
						lease.abort();
						if (throws) throw failure;
						return "t";
					}),
				),
			);
			if (throws) await expect(lease.begin()).rejects.toBe(failure);
			else await expect(lease.begin()).rejects.toThrow("The read page has ended");
			await lease.settled;
			expect(p.sql().some((sql) => sql.startsWith("SET LOCAL"))).toBe(false);
			expect(p.sql().at(-1)).toBe("ROLLBACK");
			expect(p.released).toEqual([true]);
		}
	});

	test("abort while SET LOCAL is in flight rolls back once it completes", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inSet = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const p = pool({
			hold: (sql) => {
				if (!sql.startsWith("SET LOCAL")) return undefined;
				entered();
				return gate;
			},
		});
		const lease = leaseOf(
			createPgExecutor(
				p.source,
				tenantOptions(() => "t"),
			),
		);
		const begin = lease.begin();
		await inSet;
		lease.abort();
		expect(p.sql().at(-1)).toStartWith("SET LOCAL");
		release();
		const opened = await begin;
		await expect(opened.query("SELECT 1")).rejects.toThrow("The read page has ended");
		await lease.settled;
		expect(p.sql().at(-1)).toBe("ROLLBACK");
		expect(p.released).toEqual([true]);
	});
});

describe("checked-executor identity with a tenant context", () => {
	const source: TenantIdentityAdapter = {
		async resolvePrincipal() {
			throw new Error("unexpected lookup");
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const projection = createPostgresLocalIdentityProjection({ table: "subjects" });
	const resource = {
		resourceType: "project",
		table: ["public", "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow() {
			throw new Error();
		},
	} as const;
	const config = {
		resource: "project",
		ownershipRole: "owner",
		memberRoles: [{ label: "viewer", rules: [{ effect: "allow", permission: "project:read" }] }],
		actions: { read: "project:read" },
		management: {
			members: "project:manage",
			invitations: "project:invite",
			ownership: "project:transfer",
		},
	} as const;

	test("registration, leases, listing evidence, stacks and migration plans accept the executor", async () => {
		const p = pool();
		const executor = createPgExecutor(
			p.source,
			tenantOptions(() => "t"),
		);
		expect(isCheckedPgExecutor(executor)).toBe(true);
		// Isolation-verified registration: no second SHOW inside the serializable wrapper.
		await openSerializableTransaction(executor, async () => undefined);
		expect(p.statements.filter((sql) => sql === "SHOW transaction_isolation")).toHaveLength(1);
		expect(openPgReadPageLease(executor, { remainingMs: () => 1_000 })).toBeDefined();
		const listingCursorKey = generateListingCursorKey();
		const definition = defineShareableResource({
			...config,
			adapter: createPostgresSharingAdapter({
				executor,
				resource,
				pageIdentity: { source, resolver: projection.identity },
				lockEligibleSubjects: projection.lockEligibleSubjects,
			}),
		});
		expect(
			createSharing({
				definition,
				identity: source,
				listingCursorKey,
				invitationTokens: {
					issue() {
						throw new Error();
					},
					digest() {
						throw new Error();
					},
				},
				requireCapabilities: ["listing"],
			}),
		).toBeDefined();
		const stack = await createPostgresSharingStack({
			definition,
			storage: { executor },
			identity: { source, projection: { table: "subjects" } },
			descriptors: { project: resource },
			listingCursorKey,
			features: { listing: true },
		});
		expect(stack.sharing).toBeDefined();
		expect(
			planPostgresSharingStackMigrations({
				storage: { executor },
				descriptors: { project: resource },
			}).compile(),
		).toContain("CREATE TABLE");
	});
});
