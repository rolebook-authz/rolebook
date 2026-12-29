/**
 * The request `audit.list` gives Sharing's reader: the fields it holds, and that the type check of
 * the package fails when Sharing renames one of them.
 */
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSigningKeyPair } from "@rolebook/console-protocol";
import type { AuditReadRequest } from "@rolebook/sharing/internal/transaction-runtime";
import { auditList } from "../src/audit-read.js";
import type { AuditReader } from "../src/audit-read.js";
import { createMemoryConnectorStateStore } from "../src/index.js";
import { resolveOptions } from "../src/options.js";
import { many, openSqliteWorld, RANGE, readerOf, row } from "./audit-read-fixture.js";
import { CONSOLE, ENVIRONMENT, schema, SERVICE_KEY, TENANT } from "./fixture.js";

const CONNECTOR = join(import.meta.dir, "..");
const ROOT = join(CONNECTOR, "../..");
const TSC = join(ROOT, "node_modules/typescript/bin/tsc");

test("the reader is given exactly the fields of the command, and a position only to continue", async () => {
	const world = await openSqliteWorld();
	try {
		await world.insert(many(3, (index) => row(index)));
		const resolved = resolveOptions({
			url: "ws://127.0.0.1:1/none",
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKeys: [await generateSigningKeyPair()],
			sharing: world.sharing,
			consolePrincipal: CONSOLE,
			isTenantEnabled: () => true,
			schema,
			state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
			auditRead: { authorize: () => true },
		});
		const real = readerOf(world.sharing);
		const requests: AuditReadRequest[] = [];
		const reader = {
			resourceType: "project",
			read: (request: AuditReadRequest) => {
				requests.push(request);
				return real.read(request);
			},
		} as AuditReader;
		const options = {
			...resolved,
			auditReadSettings: {
				...(resolved.auditReadSettings as NonNullable<typeof resolved.auditReadSettings>),
				readers: new Map([["project", reader]]),
			},
		};
		const list = async (more: object) => {
			const input = { tenantId: TENANT, resourceType: "project", range: RANGE, limit: 1, ...more };
			const now = Date.now();
			const outcome = await auditList(options, input, now + 15_000, now, performance.now());
			if (!outcome.ok) throw new Error(outcome.failure.code);
			return outcome.result.nextCursor;
		};
		const common = { tenantId: TENANT, resourceType: "project", range: RANGE, order: "desc" };
		const { position: after } = (await real.read({ ...common, order: "desc", limit: 1 }))
			.rows[0] as { position: AuditReadRequest["after"] };
		for (const filter of [{}, { resourceId: "prj_1" }]) {
			requests.length = 0;
			const cursor = await list(filter);
			await list({ ...filter, cursor });
			// `toStrictEqual` also tells an absent field from one that is `undefined`.
			expect(requests).toStrictEqual([
				{ ...common, ...filter, limit: 1 },
				{ ...common, ...filter, after, limit: 1 },
			] as AuditReadRequest[]);
			for (const request of requests) expect(Object.isFrozen(request)).toBe(true);
		}
	} finally {
		await world.close();
	}
});

test("the type check fails when Sharing renames a field of the request", () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-audit-request-")));
	try {
		// Declarations of the installed Sharing, which each case changes in one place.
		const declarations = join(directory, "sharing");
		cpSync(join(ROOT, "packages/sharing/dist"), declarations, { recursive: true });
		const file = join(declarations, "audit-reader.d.ts");
		const original = readFileSync(file, "utf8");
		writeFileSync(
			join(directory, "tsconfig.json"),
			JSON.stringify({
				extends: join(CONNECTOR, "tsconfig.json"),
				compilerOptions: {
					noEmit: true,
					rootDir: "/",
					skipLibCheck: true,
					typeRoots: [join(ROOT, "node_modules/@types")],
					paths: {
						"@rolebook/core": [join(ROOT, "dist/index")],
						"@rolebook/sharing/internal/transaction-runtime": [
							join(declarations, "internal/transaction-runtime.d.ts"),
						],
					},
				},
				include: [],
				files: [join(CONNECTOR, "src/audit-read.ts")],
			}),
		);
		const check = (rename?: string) => {
			const start = original.indexOf("export interface AuditReadRequest {");
			const end = original.indexOf("\n}", start);
			if (start === -1 || end === -1) throw new Error("No declaration of AuditReadRequest");
			const request = original.slice(start, end);
			const changed =
				rename === undefined ? request : request.replace(`${rename}?:`, `${rename}Renamed?:`);
			if (rename !== undefined && changed === request) throw new Error(`No field ${rename}`);
			writeFileSync(file, original.slice(0, start) + changed + original.slice(end));
			const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, TSC, "-p", "."], {
				cwd: directory,
			});
			return { ok: exitCode === 0, output: `${stdout.toString()}${stderr.toString()}` };
		};
		expect(check()).toEqual({ ok: true, output: "" });
		for (const field of ["after", "resourceId"]) {
			const { ok, output } = check(field);
			expect(ok).toBe(false);
			expect(output).toContain(`'${field}' does not exist`);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 60_000);
