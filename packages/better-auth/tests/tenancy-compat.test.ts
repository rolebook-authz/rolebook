/**
 * Bound tenancy kits beside an ordinary application (Publish 1 compatibility): Better Auth's own
 * unmodified migrations and unrelated application tables before enrollment and arming; DDL the
 * application keeps doing after arming (new columns, indexes on unmapped columns, child tables
 * referencing the user and resource tables); and the fail-closed boundary that remains (incoming
 * foreign keys into Rolebook's own tables, mapped-column and trigger tampering, a ledger table
 * referencing the user table). PostgreSQL also covers how pools reach Better Auth's bare user
 * table: a plain pool on `public`, the `?options=` URL form, a role-level `search_path`, a TEMP
 * `"user"` shadow at every step, and readiness over the ledger.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import pg from "pg";
import { RolebookConfigurationError } from "../src/errors.js";
import { planReconciliation } from "../src/membership-reconciliation-plan.js";
import { POSTGRES_URL } from "./pg.js";
import {
	mandate,
	TENANT,
	type TenancyWorld,
	USERS,
	type WorldInput,
	withPostgresWorld,
	withSqliteWorld,
} from "./tenancy-fixture.js";

setDefaultTimeout(180_000);

type Dialect = "sqlite" | "postgres";
type WithWorld = (input: WorldInput, run: (world: TenancyWorld) => Promise<void>) => Promise<void>;

const ENGINES: readonly [Dialect, WithWorld, boolean][] = [
	["sqlite", withSqliteWorld, false],
	["postgres", withPostgresWorld, POSTGRES_URL === undefined],
];

/** Ordinary application objects that exist before the kit is enrolled. */
const APPLICATION: Record<Dialect, string> = {
	sqlite:
		"CREATE TABLE invoices(id TEXT PRIMARY KEY, total INTEGER); CREATE VIEW invoice_totals AS SELECT id, total FROM invoices; CREATE TABLE notes(id TEXT PRIMARY KEY, author TEXT REFERENCES invoices(id))",
	postgres:
		"CREATE TABLE public.invoices(id text PRIMARY KEY, total integer); CREATE VIEW public.invoice_totals AS SELECT id, total FROM public.invoices; CREATE SEQUENCE public.invoice_numbers; CREATE TABLE app.notes(id text PRIMARY KEY, author text REFERENCES public.invoices(id))",
};

/** The removal mandate of a single-mode enrolled member. */
const removal = (subjectId: string) => mandate({ subjectId, oldM: null, oldU: `inc-${subjectId}` });

/** The first admission of a new eligible user, then a full removal of the member. */
async function exerciseAdmissionAndReconciliation(w: TenancyWorld): Promise<void> {
	await w.writer.addUser("u-new");
	expect(await w.operator.admitFirst({ tenantId: TENANT, subjectId: "u-new" })).toEqual({
		status: "admitted",
		generation: 2n,
	});
	expect((await w.admit("u-new")).status).toBe("ready");
	const remove = removal(USERS.member);
	expect(await w.operator.reconcile("start", remove)).toEqual({ status: "blocked" });
	expect(await w.operator.reconcile("step", remove)).toEqual({ status: "blocked" });
	expect(await w.operator.reconcile("finish", remove)).toEqual({ status: "retired" });
	expect((await w.admit(USERS.member)).status).toBe("no_active_organization");
}

/** The armed kit refuses a first admission once its seal no longer matches. */
async function expectUnproven(w: TenancyWorld): Promise<void> {
	await w.writer.addUser("u-late");
	expect(await w.operator.admitFirst({ tenantId: TENANT, subjectId: "u-late" })).toEqual({
		status: "refused",
		reason: "unproven",
	});
}

for (const [dialect, withWorld, skip] of ENGINES) {
	const user = (w: TenancyWorld) => w.tables.user;
	const ledger = (name: string) => (dialect === "postgres" ? `ledger.${name}` : name);

	describe.skipIf(skip)(`${dialect}: Better Auth and application tables`, () => {
		test("unmodified Better Auth migrations and ordinary tables before enrollment and arming", () =>
			withWorld({ mode: "single", betterAuth: true, prelude: APPLICATION[dialect] }, async (w) => {
				// Better Auth's own children of the user table, cascading on delete.
				await w.query(
					`INSERT INTO ${dialect === "postgres" ? "auth." : ""}session(id, "expiresAt", token, "createdAt", "updatedAt", "userId") VALUES ('s1', CURRENT_TIMESTAMP, 't1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)`,
					[USERS.owner],
				);
				expect(await w.kit.ready()).toBe(true);
				const doc = await w.createDocument("d-compat");
				const owner = (await w.sharing(USERS.owner)) as unknown as {
					authorize(input: object): Promise<{ readonly allowed: boolean }>;
				};
				expect((await owner.authorize({ resource: doc, action: "read" })).allowed).toBe(true);
				await exerciseAdmissionAndReconciliation(w);
			}));

		test("after arming: new user columns, unmapped indexes and child tables keep the seal", () =>
			withWorld({ mode: "single", betterAuth: true }, async (w) => {
				const documents = w.tables.documents;
				const appPrefix = dialect === "postgres" ? "app." : "";
				for (const ddl of [
					`ALTER TABLE ${user(w)} ADD COLUMN nickname TEXT`,
					`ALTER TABLE ${user(w)} ADD COLUMN plan TEXT NOT NULL DEFAULT 'free' CHECK (plan <> '')`,
					...(dialect === "postgres"
						? [`ALTER TABLE ${user(w)} ALTER COLUMN name DROP NOT NULL`]
						: []),
					`CREATE TABLE ${appPrefix}folder(id TEXT PRIMARY KEY)`,
					`ALTER TABLE ${user(w)} ADD COLUMN folder_id TEXT REFERENCES ${appPrefix}folder(id)`,
					`CREATE INDEX user_name_idx ON ${user(w)} (name)`,
					`CREATE INDEX user_nickname_idx ON ${user(w)} (nickname)`,
					`CREATE TABLE ${appPrefix}profile(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES ${user(w)}(id) ON DELETE CASCADE)`,
					`CREATE TABLE ${appPrefix}attachment(tenant_id TEXT NOT NULL, doc_id TEXT NOT NULL, FOREIGN KEY (tenant_id, doc_id) REFERENCES ${documents}(tenant_id, id) ON DELETE CASCADE)`,
					`ALTER TABLE ${documents} ADD COLUMN title TEXT NOT NULL DEFAULT 'untitled' CHECK (title <> '')`,
				])
					await w.query(ddl);
				expect(await w.kit.ready()).toBe(true);
				await w.createDocument("d-after");
				await exerciseAdmissionAndReconciliation(w);
			}));

		test("a membership table referencing the user table: sealed with its foreign key", () =>
			withWorld(
				{
					mode: "membership-table",
					betterAuth: true,
					prelude:
						dialect === "postgres"
							? `DROP TABLE org.membership; CREATE TABLE org.membership(tenant_id text NOT NULL, user_id text NOT NULL CONSTRAINT membership_user_fk REFERENCES auth."user"(id) ON DELETE CASCADE, tenure text, status text, UNIQUE(user_id, tenant_id))`
							: `DROP TABLE membership; CREATE TABLE membership(tenant_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, tenure TEXT, status TEXT, UNIQUE(user_id, tenant_id))`,
				},
				async (w) => {
					await w.query(
						`CREATE TABLE ${dialect === "postgres" ? "app." : ""}seat(user_id TEXT REFERENCES ${user(w)}(id))`,
					);
					await w.writer.addUser("u-new");
					await w.writer.addMembership("u-new", TENANT, "t-new");
					expect(await w.operator.admitFirst({ tenantId: TENANT, subjectId: "u-new" })).toEqual({
						status: "admitted",
						generation: 2n,
					});
					if (dialect === "postgres") {
						await w.query("ALTER TABLE org.membership DROP CONSTRAINT membership_user_fk");
						await w.writer.addUser("u-late");
						await w.writer.addMembership("u-late", TENANT, "t-late");
						expect(await w.operator.admitFirst({ tenantId: TENANT, subjectId: "u-late" })).toEqual({
							status: "refused",
							reason: "unproven",
						});
					}
				},
			));

		test("mapped-column tampering after arming breaks the seal", () =>
			withWorld({ mode: "single", betterAuth: true }, async (w) => {
				await w.query(`CREATE INDEX user_incarnation_idx ON ${user(w)} (incarnation)`);
				await expectUnproven(w);
			}));

		test("a user trigger after arming breaks the seal", () =>
			withWorld({ mode: "single", betterAuth: true }, async (w) => {
				if (dialect === "sqlite")
					await w.query(`CREATE TRIGGER user_touch AFTER UPDATE ON "user" BEGIN SELECT 1; END`);
				else
					await w.query(
						`CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER user_touch BEFORE UPDATE ON auth."user" FOR EACH ROW EXECUTE FUNCTION app.touch()`,
					);
				await expectUnproven(w);
			}));

		test("an incoming foreign key into a Rolebook table refuses enrollment", async () => {
			const child = `CREATE TABLE deployment_note(deployment_id TEXT REFERENCES ${dialect === "postgres" ? "ledger." : ""}rb_deployment(deployment_id))`;
			await expect(
				withWorld(
					{
						mode: "single",
						betterAuth: true,
						beforeEnroll: async (query) => {
							await query(dialect === "postgres" ? child.replace("TABLE ", "TABLE app.") : child);
						},
					},
					async () => {},
				),
			).rejects.toThrow("enrollment refused: boundary_unproven");
		});

		test("an incoming foreign key into a Rolebook table refuses arming", () =>
			withWorld({ mode: "single", betterAuth: true, armed: false }, async (w) => {
				await w.query(
					`CREATE TABLE ${dialect === "postgres" ? "app." : ""}deployment_note(deployment_id TEXT REFERENCES ${ledger("rb_deployment")}(deployment_id))`,
				);
				await expect(w.arm()).rejects.toThrow("unproven");
				await w.query(`DROP TABLE ${dialect === "postgres" ? "app." : ""}deployment_note`);
				await w.arm();
				expect(await w.kit.ready()).toBe(true);
			}));

		test("a dropped ledger table makes the kit unready", () =>
			withWorld({ mode: "single", betterAuth: true }, async (w) => {
				expect(await w.kit.ready()).toBe(true);
				await w.query(
					`DROP TABLE ${ledger("rb_binding")}${dialect === "postgres" ? " CASCADE" : ""}`,
				);
				expect(await w.kit.ready()).toBe(false);
			}));

		test("swapping a mapped column with an unmapped column after arming breaks the seal", () =>
			withWorld({ mode: "single", betterAuth: true }, async (w) => {
				await w.writer.addUser("u-swap");
				await w.writer.suspend("u-swap");
				await w.query(
					`ALTER TABLE ${user(w)} ADD COLUMN newsletter ${dialect === "postgres" ? "boolean NOT NULL DEFAULT true" : "INTEGER NOT NULL DEFAULT 1"}`,
				);
				await w.query(`ALTER TABLE ${user(w)} RENAME COLUMN active TO active_old`);
				await w.query(`ALTER TABLE ${user(w)} RENAME COLUMN newsletter TO active`);
				expect(await w.operator.admitFirst({ tenantId: TENANT, subjectId: "u-swap" })).toEqual({
					status: "refused",
					reason: "unproven",
				});
			}));

		test("an incoming foreign key into a Rolebook table after arming breaks the seal", () =>
			withWorld({ mode: "single", betterAuth: true }, async (w) => {
				await w.query(
					`CREATE TABLE ${dialect === "postgres" ? "app." : ""}late_note(deployment_id TEXT REFERENCES ${ledger("rb_deployment")}(deployment_id))`,
				);
				await expectUnproven(w);
			}));

		test("an outgoing foreign key from an unmapped column into a Rolebook table after arming breaks the seal", () =>
			withWorld({ mode: "single", betterAuth: true }, async (w) => {
				await w.query(
					`ALTER TABLE ${user(w)} ADD COLUMN dep_id TEXT REFERENCES ${ledger("rb_deployment")}(deployment_id)`,
				);
				await expectUnproven(w);
			}));
	});
}

describe("sqlite: TEMP shadows", () => {
	test("a TEMP user or ledger table makes the kit unready and refuses enrollment", async () => {
		await withSqliteWorld({ mode: "single", betterAuth: true }, async (w) => {
			expect(await w.kit.ready()).toBe(true);
			// On Better Auth's own raw connection.
			for (const name of ['"USER"', "rb_binding"]) {
				await w.query(`CREATE TEMP TABLE ${name}(id TEXT)`);
				expect([name, await w.kit.ready()]).toEqual([name, false]);
				await w.query(`DROP TABLE temp.${name}`);
			}
			await w.query(`CREATE TEMP VIEW rb_family AS SELECT 1 AS one`);
			expect(await w.kit.ready()).toBe(false);
			await w.query("DROP VIEW temp.rb_family");
			expect(await w.kit.ready()).toBe(true);
		});
		await expect(
			withSqliteWorld(
				{
					mode: "single",
					betterAuth: true,
					beforeEnroll: async (query) => {
						await query(`CREATE TEMP TABLE "user"(id TEXT)`);
					},
				},
				async () => {},
			),
		).rejects.toThrow("enrollment refused:");
	});

	test("column-level CHECKs referencing mapped columns or constants break the seal; own column CHECKs keep it", async () => {
		await withSqliteWorld({ mode: "single", betterAuth: true }, async (w) => {
			await w.query(`ALTER TABLE "user" ADD COLUMN flag TEXT CHECK (flag <> '')`);
			await w.writer.addUser("u-own-check");
			expect(await w.operator.admitFirst({ tenantId: TENANT, subjectId: "u-own-check" })).toEqual({
				status: "admitted",
				generation: 2n,
			});
		});
		for (const check of ["CHECK (id <> 'zz')", "CHECK (1 = 1)"]) {
			await withSqliteWorld({ mode: "single", betterAuth: true }, async (w) => {
				await w.query(`ALTER TABLE "user" ADD COLUMN flag TEXT ${check}`);
				await expectUnproven(w);
			});
		}
		await withSqliteWorld({ mode: "single", betterAuth: true }, async (w) => {
			await w.query("CREATE TABLE ext(id TEXT PRIMARY KEY)");
			await w.query(
				`ALTER TABLE "user" ADD COLUMN ext_id TEXT REFERENCES ext(id) ON DELETE SET DEFAULT CHECK (active = 1 OR id = 'u-outsider')`,
			);
			await expectUnproven(w);
		});
		await withSqliteWorld({ mode: "single", betterAuth: true }, async (w) => {
			await w.query(
				"CREATE TABLE rblm_note(deployment_id TEXT REFERENCES rb_deployment(deployment_id))",
			);
			await expectUnproven(w);
		});
	});
});

describe.skipIf(POSTGRES_URL === undefined)("postgres: how pools reach the bare user table", () => {
	const PATH = "rolebook,auth,pg_catalog";

	test("a plain pool with Better Auth on public", () =>
		withPostgresWorld(
			{
				mode: "single",
				betterAuth: true,
				authSchema: "public",
				options: { catalog: { sharingSchema: "public" } },
				pool: (url) => new pg.Pool({ connectionString: url, max: 6 }),
			},
			async (w) => {
				expect((await w.query("SHOW search_path"))[0]?.search_path).toBe('"$user", public');
				expect(await w.kit.ready()).toBe(true);
				await exerciseAdmissionAndReconciliation(w);
			},
		));

	test("the ?options= connection-string form", () =>
		withPostgresWorld(
			{
				mode: "single",
				betterAuth: true,
				pool: (url) => {
					const target = new URL(url);
					target.searchParams.set("options", `-c search_path=${PATH}`);
					return new pg.Pool({ connectionString: target.toString(), max: 6 });
				},
			},
			async (w) => {
				expect(
					String((await w.query("SHOW search_path"))[0]?.search_path).replaceAll(" ", ""),
				).toBe(PATH);
				expect(await w.kit.ready()).toBe(true);
				await exerciseAdmissionAndReconciliation(w);
			},
		));

	test("a role-level search_path in the database", () => {
		let database = "";
		return withPostgresWorld(
			{
				mode: "single",
				betterAuth: true,
				setup: async (url) => {
					database = new URL(url).pathname.slice(1);
					const setup = new pg.Pool({ connectionString: url, max: 1 });
					try {
						await setup.query(
							`ALTER ROLE CURRENT_USER IN DATABASE "${database}" SET search_path = ${PATH}`,
						);
					} finally {
						await setup.end();
					}
				},
				pool: (url) => new pg.Pool({ connectionString: url, max: 6 }),
			},
			async (w) => {
				expect(
					String((await w.query("SHOW search_path"))[0]?.search_path).replaceAll(" ", ""),
				).toBe(PATH);
				expect(await w.kit.ready()).toBe(true);
				await exerciseAdmissionAndReconciliation(w);
				await w.query(`ALTER ROLE CURRENT_USER IN DATABASE "${database}" RESET search_path`);
			},
		);
	});

	test("a search_path without Better Auth's schema refuses migrations before any DDL", async () => {
		const error = await withPostgresWorld(
			{
				mode: "single",
				betterAuth: true,
				pool: (url) =>
					new pg.Pool({
						connectionString: url,
						max: 6,
						options: "-c search_path=rolebook,pg_catalog",
					}),
			},
			async () => {},
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(RolebookConfigurationError);
		expect((error as RolebookConfigurationError).code).toBe("IDENTITY_SCHEMA_MISMATCH");
	});

	/** A one-connection pool whose connections start with a TEMP `"user"` while `shadow` holds. */
	const shadowed = (state: { shadow: boolean }) => (url: string) => {
		const pool = new pg.Pool({
			connectionString: url,
			max: 1,
			options: `-c search_path=${PATH}`,
		});
		pool.on("connect", (client) => {
			if (state.shadow) void client.query(`CREATE TEMP TABLE "user"(id text)`);
		});
		return pool;
	};

	test("a TEMP user shadow refuses migrations", async () => {
		const error = await withPostgresWorld(
			{ mode: "single", betterAuth: true, pool: shadowed({ shadow: true }) },
			async () => {},
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((error as RolebookConfigurationError).code).toBe("IDENTITY_SCHEMA_MISMATCH");
	});

	test("a TEMP user shadow refuses enrollment", async () => {
		await expect(
			withPostgresWorld(
				{
					mode: "single",
					betterAuth: true,
					pool: shadowed({ shadow: false }),
					beforeEnroll: async (query) => {
						await query(`CREATE TEMP TABLE "user"(id text)`);
					},
				},
				async () => {},
			),
		).rejects.toThrow("enrollment refused: schema_incompatible");
	});

	test("a TEMP user shadow refuses arming and makes the kit unready", () =>
		withPostgresWorld(
			{ mode: "single", betterAuth: true, armed: false, pool: shadowed({ shadow: false }) },
			async (w) => {
				await w.query(`CREATE TEMP TABLE "user"(id text)`);
				expect(await w.kit.ready()).toBe(false);
				await expect(w.arm()).rejects.toThrow("unproven");
				await w.query(`DROP TABLE pg_temp."user"`);
				expect(await w.kit.ready()).toBe(true);
				await w.arm();
				await exerciseAdmissionAndReconciliation(w);
			},
		));

	test("a ledger table referencing the user table after arming breaks the seal", () =>
		withPostgresWorld({ mode: "single", betterAuth: true }, async (w) => {
			await w.query(
				`ALTER TABLE ledger.rb_binding ADD CONSTRAINT rb_binding_user_fk FOREIGN KEY (subject_id) REFERENCES auth."user"(id)`,
			);
			await expectUnproven(w);
		}));

	test("bare _rolebook_owner refuses enrollment and arming, and a partitioned signature table refuses enrollment", async () => {
		await expect(
			withPostgresWorld(
				{
					mode: "single",
					betterAuth: true,
					beforeEnroll: async (query) => {
						await query("CREATE TABLE app._rolebook_owner(id text)");
					},
				},
				async () => {},
			),
		).rejects.toThrow("enrollment refused: boundary_unproven");
		await withPostgresWorld({ mode: "single", betterAuth: true, armed: false }, async (w) => {
			await w.query("CREATE TABLE app._rolebook_owner(id text)");
			await expect(w.arm()).rejects.toThrow("unproven");
		});
		await expect(
			withPostgresWorld(
				{
					mode: "single",
					betterAuth: true,
					beforeEnroll: async (query) => {
						await query(
							"CREATE TABLE app.z_tenant_role(tenant_id text, resource_type text, name text, template text, rules text, defined_at_revision integer) PARTITION BY LIST (tenant_id)",
						);
					},
				},
				async () => {},
			),
		).rejects.toThrow("enrollment refused: boundary_unproven");
	});

	test("whole-row CHECK and drop/re-add of the last mapped column break the seal", async () => {
		await withPostgresWorld({ mode: "single", betterAuth: true }, async (w) => {
			await w.query(
				`CREATE FUNCTION app.row_ok(auth."user") RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT true $$; ALTER TABLE auth."user" ADD CONSTRAINT user_whole_row CHECK (app.row_ok(auth."user".*))`,
			);
			await expectUnproven(w);
		});
		await withPostgresWorld({ mode: "single", betterAuth: true }, async (w) => {
			await w.query(`ALTER TABLE auth."user" DROP COLUMN active`);
			await w.query(`ALTER TABLE auth."user" ADD COLUMN active boolean DEFAULT true`);
			await expectUnproven(w);
		});
	});

	test("a table rewrite that clears atthasmissing on a mapped column keeps the seal", async () => {
		const addMissing = async (query: (sql: string) => Promise<unknown>) => {
			await query(
				`ALTER TABLE auth."user" DROP COLUMN active; ALTER TABLE auth."user" ADD COLUMN active boolean DEFAULT true`,
			);
		};
		const hasMissing = async (w: TenancyWorld) =>
			(
				await w.query(
					`SELECT a.atthasmissing FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'auth' AND c.relname = 'user' AND a.attname = 'active' AND NOT a.attisdropped`,
				)
			)[0]?.atthasmissing;
		await withPostgresWorld(
			{ mode: "single", betterAuth: true, beforeEnroll: addMissing },
			async (w) => {
				expect(await hasMissing(w)).toBe(true);
				await w.query(`VACUUM FULL auth."user"`);
				expect(await hasMissing(w)).toBe(false);
				await exerciseAdmissionAndReconciliation(w);
			},
		);
		await withPostgresWorld(
			{ mode: "single", betterAuth: true, beforeEnroll: addMissing },
			async (w) => {
				expect(await hasMissing(w)).toBe(true);
				await w.query(`ALTER TABLE auth."user" ADD COLUMN rnd uuid DEFAULT gen_random_uuid()`);
				expect(await hasMissing(w)).toBe(false);
				await exerciseAdmissionAndReconciliation(w);
			},
		);
	});
});

test("planReconciliation requires an explicit bareUser flag", async () => {
	await expect(
		Promise.resolve().then(() =>
			planReconciliation({ deploymentId: "deployment-1" } as never, "epoch-1", {} as never),
		),
	).rejects.toThrow("unproven");
});
