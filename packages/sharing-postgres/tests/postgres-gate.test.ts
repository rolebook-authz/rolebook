import { describe, expect, test } from "bun:test";
import { resolvePostgresWorkerUrls } from "./postgres-gate.js";

describe("resolvePostgresWorkerUrls", () => {
	test("uses the direct URLs in single-process runs", () => {
		expect(
			resolvePostgresWorkerUrls({
				ROLEBOOK_POSTGRES_TEST_URL: "postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
				ROLEBOOK_POSTGRES_LEGACY_ROLE_URL:
					"postgresql://rolebook_legacy_writer:pw@127.0.0.1:5432/rolebook",
				ROLEBOOK_REQUIRE_POSTGRES: "1",
			}),
		).toEqual({
			testUrl: "postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
			legacyRoleUrl: "postgresql://rolebook_legacy_writer:pw@127.0.0.1:5432/rolebook",
			required: true,
		});
	});

	test("assigns each parallel worker its own PostgreSQL server URL", () => {
		expect(
			resolvePostgresWorkerUrls({
				BUN_TEST_WORKER_ID: "2",
				ROLEBOOK_POSTGRES_TEST_URL: "postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
				ROLEBOOK_POSTGRES_TEST_URLS: [
					"postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
					"postgresql://rolebook_contract:pw@127.0.0.1:5433/rolebook",
					"postgresql://rolebook_contract:pw@127.0.0.1:5434/rolebook",
				].join(","),
				ROLEBOOK_POSTGRES_LEGACY_ROLE_URLS: [
					"postgresql://rolebook_legacy_writer:pw@127.0.0.1:5432/rolebook",
					"postgresql://rolebook_legacy_writer:pw@127.0.0.1:5433/rolebook",
					"postgresql://rolebook_legacy_writer:pw@127.0.0.1:5434/rolebook",
				].join(","),
				ROLEBOOK_REQUIRE_POSTGRES: "1",
			}),
		).toEqual({
			testUrl: "postgresql://rolebook_contract:pw@127.0.0.1:5433/rolebook",
			legacyRoleUrl: "postgresql://rolebook_legacy_writer:pw@127.0.0.1:5433/rolebook",
			required: true,
		});
	});

	test("fails closed when parallel workers are given only a shared database URL", () => {
		expect(() =>
			resolvePostgresWorkerUrls({
				BUN_TEST_WORKER_ID: "1",
				ROLEBOOK_POSTGRES_TEST_URL: "postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
			}),
		).toThrow(/ROLEBOOK_POSTGRES_TEST_URLS/);
	});

	test("fails closed when two parallel worker URLs share the same PostgreSQL server endpoint", () => {
		expect(() =>
			resolvePostgresWorkerUrls({
				BUN_TEST_WORKER_ID: "1",
				ROLEBOOK_POSTGRES_TEST_URLS: [
					"postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook?application_name=w1",
					"postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook?application_name=w2",
				].join(","),
			}),
		).toThrow(/distinct PostgreSQL server endpoint/);

		expect(() =>
			resolvePostgresWorkerUrls({
				BUN_TEST_WORKER_ID: "1",
				ROLEBOOK_POSTGRES_TEST_URLS: [
					"postgresql://rolebook_contract_w1:pw@127.0.0.1:5432/rolebook_w1",
					"postgresql://rolebook_contract_w2:pw@127.0.0.1:5432/rolebook_w2",
				].join(","),
			}),
		).toThrow(/distinct PostgreSQL server endpoint/);
	});

	test("fails closed when worker ID is invalid or out of range, or legacy URL targets another cluster", () => {
		expect(() =>
			resolvePostgresWorkerUrls({
				BUN_TEST_WORKER_ID: "0",
				ROLEBOOK_POSTGRES_TEST_URLS: "postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
			}),
		).toThrow(/Invalid BUN_TEST_WORKER_ID/);

		expect(() =>
			resolvePostgresWorkerUrls({
				BUN_TEST_WORKER_ID: "3",
				ROLEBOOK_POSTGRES_TEST_URLS: [
					"postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
					"postgresql://rolebook_contract:pw@127.0.0.1:5433/rolebook",
				].join(","),
			}),
		).toThrow(/exceeds ROLEBOOK_POSTGRES_TEST_URLS count/);

		expect(() =>
			resolvePostgresWorkerUrls({
				BUN_TEST_WORKER_ID: "1",
				ROLEBOOK_POSTGRES_TEST_URLS: [
					"postgresql://rolebook_contract:pw@127.0.0.1:5432/rolebook",
					"postgresql://rolebook_contract:pw@127.0.0.1:5433/rolebook",
				].join(","),
				ROLEBOOK_POSTGRES_LEGACY_ROLE_URLS: [
					"postgresql://rolebook_legacy_writer:pw@127.0.0.1:5433/rolebook",
					"postgresql://rolebook_legacy_writer:pw@127.0.0.1:5432/rolebook",
				].join(","),
			}),
		).toThrow(/same server endpoint and database/);
	});

	test("fails closed when PostgreSQL is required and no URL is configured", () => {
		expect(() => resolvePostgresWorkerUrls({ ROLEBOOK_REQUIRE_POSTGRES: "1" })).toThrow(
			/ROLEBOOK_REQUIRE_POSTGRES is set/,
		);
		expect(resolvePostgresWorkerUrls({})).toEqual({
			testUrl: undefined,
			legacyRoleUrl: undefined,
			required: false,
		});
	});
});
