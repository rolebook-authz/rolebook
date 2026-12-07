/**
 * core.recursive-ancestry/1 in Sharing: the configuration gate CS-7, policy handling CS-8, the
 * type-level walk CS-6 and the policy-store digest of the CS-4 golden vector.
 *
 * Sharing passes Core whatever ancestor chain the application supplies, and inside a same-type
 * run Core cannot detect an omitted ancestor (RA-19). Until `sharing.hierarchy-writes/1` supplies
 * chains from a managed hierarchy relation, no Sharing resource type may be recursive or sit below
 * a recursive type. A recursive type elsewhere in the policy is kept whole, never dropped.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy, type RolebookPolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	policyDigest,
} from "../src/index.js";
import { resourceTypeIsWithinScope } from "../src/prefilter.js";
import { contractPolicy, createPolicyLab, invitationKey } from "./policy-harness.js";

const actor = { type: "user", id: "operator" } as const;

function catalog(type: string) {
	return {
		[type]: {
			memberRoles: { viewer: `${type}_viewer` },
			ownershipRole: `${type}_owner`,
			actions: { read: `${type}:read` },
			management: {
				members: `${type}:manage`,
				invitations: `${type}:manage`,
				ownership: `${type}:manage`,
			},
			adapter: createMemorySharingAdapter(),
		},
	};
}

type Definitions = Record<string, { actions: string[]; parent?: string; recursive?: true }>;

function policyFor(resources: Definitions): RolebookPolicy {
	const roles: Record<string, unknown> = {};
	for (const type of Object.keys(resources)) {
		roles[`${type}_owner`] = { scope: type, rules: [{ effect: "allow", permission: `${type}:*` }] };
		roles[`${type}_viewer`] = {
			scope: type,
			rules: [{ effect: "allow", permission: `${type}:read` }],
		};
	}
	return definePolicy({ resources, roles } as never) as unknown as RolebookPolicy;
}

const actions = ["read", "manage"];

describe("CS-7: defineSharing refuses a Sharing type at or below a recursive type", () => {
	const refused: readonly [string, Definitions, string, string][] = [
		[
			"the Sharing type itself is recursive (a folder forest)",
			{ folder: { actions, recursive: true } },
			"folder",
			"folder",
		],
		[
			"the Sharing type's parent is recursive",
			{
				workspace: { actions },
				folder: { parent: "workspace", actions, recursive: true },
				document: { parent: "folder", actions },
			},
			"document",
			"folder",
		],
		[
			"a recursive type two levels above",
			{
				space: { actions, recursive: true },
				folder: { parent: "space", actions },
				document: { parent: "folder", actions },
			},
			"document",
			"space",
		],
		[
			"a recursive root above a non-recursive chain",
			{
				organization: { actions, recursive: true },
				workspace: { parent: "organization", actions },
				project: { parent: "workspace", actions },
			},
			"project",
			"organization",
		],
	];
	for (const [label, resources, type, recursive] of refused)
		test(label, () => {
			const policy = policyFor(resources);
			const message = `Sharing resource type ${type} cannot be or sit below the recursive resource type ${recursive}`;
			expect(() => defineSharing({ policy, resources: catalog(type) as never })).toThrow(message);
			expect(() =>
				createSharing({
					definition: { policy, resources: catalog(type) as never },
					invitationTokens: createHmacInvitationTokens(invitationKey),
				} as never),
			).toThrow(message);
		});

	test("one refused type refuses the whole catalog", () => {
		const policy = policyFor({
			project: { actions },
			folder: { actions, recursive: true },
		});
		expect(() =>
			defineSharing({
				policy,
				resources: { ...catalog("project"), ...catalog("folder") } as never,
			}),
		).toThrow("cannot be or sit below the recursive resource type folder");
	});

	test("the unflagged base of every refused policy is accepted", () => {
		for (const [, resources, type] of refused) {
			const unflagged = Object.fromEntries(
				Object.entries(resources).map(([name, { recursive: _flag, ...rest }]) => [name, rest]),
			);
			expect(
				Object.keys(
					defineSharing({ policy: policyFor(unflagged), resources: catalog(type) as never })
						.resources,
				),
			).toEqual([type]);
		}
	});

	test("a recursive type outside every Sharing type's chain is accepted and kept whole (CS-8)", () => {
		const policy = policyFor({
			workspace: { actions },
			project: { parent: "workspace", actions },
			folder: { parent: "workspace", actions, recursive: true },
		});
		const definition = defineSharing({ policy, resources: catalog("project") as never });
		expect(definition.policy).toBe(policy);
		expect(definition.policy.resources.folder).toEqual({
			parent: "workspace",
			actions,
			recursive: true,
		});
	});

	test("a recursive descendant does not refuse its ancestor's Sharing type", () => {
		// Only the Sharing type and the types above it are read; a type below it may be recursive.
		const policy = policyFor({
			project: { actions },
			folder: { parent: "project", actions, recursive: true },
		});
		expect(
			Object.keys(defineSharing({ policy, resources: catalog("project") as never }).resources),
		).toEqual(["project"]);
	});
});

describe("CS-7 and CS-8 through the versioned policy path", () => {
	const base = contractPolicy("contract-v1");

	test("saveDraft refuses a policy that makes the Sharing type recursive", async () => {
		const lab = await createPolicyLab();
		const flagged = definePolicy({
			resources: { project: { ...base.resources.project, recursive: true } },
			roles: base.roles,
		} as never);
		const saved = await lab.sharing.policies.saveDraft({ policy: flagged, actor });
		expect(saved).toMatchObject({ ok: false, code: "DEFINITION_INCOMPATIBLE" });
		expect(lab.sharing.current().generation).toBe("1");
	});

	test("an unrelated recursive type survives the store and activation byte for byte", async () => {
		const lab = await createPolicyLab();
		const withFolders = definePolicy({
			resources: { ...base.resources, folder: { actions: ["read"], recursive: true } },
			roles: base.roles,
		} as never);
		const withoutFlag = definePolicy({
			resources: { ...base.resources, folder: { actions: ["read"] } },
			roles: base.roles,
		} as never);
		expect(policyDigest(withFolders)).not.toBe(policyDigest(withoutFlag));
		const saved = await lab.sharing.policies.saveDraft({ policy: withFolders, actor });
		if (!saved.ok) throw new Error(saved.code);
		expect(saved.digest).toBe(policyDigest(withFolders));
		const published = await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "1",
			actor,
		});
		expect(published).toMatchObject({ ok: true, code: "ACTIVATED", generation: "2" });
		expect(lab.sharing.current()).toMatchObject({
			generation: "2",
			digest: policyDigest(withFolders),
		});
	});
});

test("CS-4: the policy-store digest of the golden vector", () => {
	const folderForest = definePolicy({
		version: "a71-folder-forest",
		resources: {
			folder: { actions: ["read"], recursive: true },
			document: { parent: "folder", actions: ["read"] },
		},
		roles: {
			folder_viewer: {
				scope: "folder",
				rules: [
					{ effect: "allow", permission: "folder:read" },
					{ effect: "allow", permission: "document:read" },
				],
			},
		},
	});
	// SHA-256 of the contract's hand-derived canonical JSON (tests/v4-recursive-ancestry-v1.test.ts).
	expect(policyDigest(folderForest)).toBe(
		"sha256:6485ade90e09a1aa3c454e485f823678503b4133dff3dcce21d18de1b7486679",
	);
});

test("CS-6: the prefilter's type walk answers the same with and without the flag", () => {
	const flagged: Definitions = {
		organization: { actions },
		workspace: { parent: "organization", actions },
		folder: { parent: "workspace", actions, recursive: true },
		document: { parent: "folder", actions },
	};
	const unflagged = Object.fromEntries(
		Object.entries(flagged).map(([name, { recursive: _flag, ...rest }]) => [name, rest]),
	);
	const withFlag = policyFor(flagged);
	const withoutFlag = policyFor(unflagged);
	const types = Object.keys(flagged);
	let compared = 0;
	for (const resourceType of types)
		for (const scopeType of types) {
			expect({
				resourceType,
				scopeType,
				within: resourceTypeIsWithinScope(withFlag, resourceType, scopeType),
			}).toEqual({
				resourceType,
				scopeType,
				within: resourceTypeIsWithinScope(withoutFlag, resourceType, scopeType),
			});
			compared += 1;
		}
	expect(compared).toBe(16);
	expect(resourceTypeIsWithinScope(withFlag, "document", "organization")).toBe(true);
	expect(resourceTypeIsWithinScope(withFlag, "workspace", "folder")).toBe(false);
});
