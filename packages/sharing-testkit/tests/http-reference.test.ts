import { describe, expect, test } from "bun:test";
import { createSharingClient } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import type {
	ResourceSharing,
	SharingResourceConfigurations,
	TenantContext,
	TenantSharing,
} from "@rolebook/sharing";
import { type SharingAdapterContractFactory, sharingAdapterContract } from "../src/index.js";
import { referenceFactory } from "./reference-fixture.js";

/**
 * Runs every adapter contract case with the module reached over HTTP: each `forTenant` becomes a
 * `@rolebook/client` bound to a `createSharingHandler` over the same memory fixture, so the wire
 * format, date revival, error mapping and allow-lists must preserve every answer the contract
 * checks. Adapter-level assertions still read storage directly.
 */
function overHttp(base: SharingAdapterContractFactory): SharingAdapterContractFactory {
	return {
		async create() {
			const fixture = await base.create();
			const handler = createSharingHandler({
				sharing: fixture.sharing,
				basePath: "/api/sharing",
				getContext: (request) => {
					const header = request.headers.get("x-contract-context");
					return header === null ? undefined : (JSON.parse(header) as TenantContext);
				},
				onInternalError: () => {},
			});
			const sharing: ResourceSharing<SharingResourceConfigurations> = {
				forTenant: (context) =>
					createSharingClient({
						baseUrl: "http://contract.test/api/sharing",
						fetch: (input, init) => handler(new Request(input, init)),
						headers: {
							"x-contract-context": JSON.stringify({
								tenantId: context.tenantId,
								actor: { type: context.actor.type, id: context.actor.id },
							}),
						},
					}) as unknown as TenantSharing<SharingResourceConfigurations>,
			};
			return { ...fixture, sharing };
		},
	};
}

/**
 * The HTTP API has no execution-lookup operation, so a tenant facade over it offers no
 * `lookupExecution`, and the two lookup cases (which require it) are not run over HTTP. They run
 * against the same memory adapter directly in memory-reference.test.ts.
 */
const NOT_OVER_HTTP = new Set([
	"looks up an idempotent change's committed outcome without executing it",
	"answers not_found, never proof of absence, once a committed record is gone",
]);

describe("the sharing adapter contract holds over the HTTP API", () => {
	const contracts = sharingAdapterContract(overHttp(referenceFactory()));
	test("every case excluded here exists in the contract", () => {
		for (const name of NOT_OVER_HTTP)
			expect(contracts.some((contract) => contract.name === name)).toBe(true);
	});
	for (const contract of contracts) {
		if (NOT_OVER_HTTP.has(contract.name)) continue;
		test(contract.name, contract.run);
	}
});
