import { expect, mock, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type VersionedResourceSharing,
} from "@rolebook/sharing";

const snippets = `${import.meta.dir}/../.snippets/rolebook-custom-roles/authz`;
const { policy } = await import(`${snippets}/policy.ts`);
const { createVersionedProjectSharing } = await import(`${snippets}/versioned-sharing.ts`);
const actor = { type: "operator", id: "ops" };
const store = createMemoryPolicyStore();
const adapter = createMemorySharingAdapter({
	fencePolicy: store.fence,
	fenceEligibleSubjects: () => true,
});
const identity: TenantIdentityAdapter = {
	resolvePrincipal: async ({ tenantId, subject }) => ({
		eligible: true,
		subject,
		tenantScope: { type: "workspace", id: tenantId },
		assignments: [],
	}),
	matchesInvitationRecipient: async () => false,
};
async function setup(): Promise<VersionedResourceSharing<SharingResourceConfigurations>> {
	const previous = {
		SHARING_INVITATION_KEY: process.env.SHARING_INVITATION_KEY,
		SHARING_LISTING_CURSOR_KEY: process.env.SHARING_LISTING_CURSOR_KEY,
	};
	try {
		process.env.SHARING_INVITATION_KEY = generateInvitationTokenKey();
		process.env.SHARING_LISTING_CURSOR_KEY = generateListingCursorKey();
		return await createVersionedProjectSharing(adapter, identity, store);
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const sharing = await setup();
mock.module(`${snippets}/operator.ts`, () => ({
	requireOperator: async () => ({ operatorId: actor.id }),
}));
const app = { ...sharing, policies: { ...sharing.policies } };
mock.module(`${snippets}/versioned-sharing-module.ts`, () => ({ sharing: app }));
const { reviewPolicyDraft } = await import(`${snippets}/operator-routes.ts`);

async function review(digest: string, sampleUserIds: string[]) {
	const response = await reviewPolicyDraft(new Request("http://app/"), {
		digest,
		tenantId: "w01",
		sampleUserIds,
	});
	return response.json();
}

test("the operator reviews five subjects and follows an empty page to the only affected tenant", async () => {
	for (let i = 1; i <= 51; i++) {
		const defined = await sharing.customRoles.define({
			tenantId: `w${String(i).padStart(2, "0")}`,
			resourceType: "project",
			name: "custom:reviewer",
			template: "editor",
			rules: [{ effect: "allow", permission: i === 51 ? "project:update" : "project:read" }],
			expectedRevision: "0",
			actor,
		});
		if (!defined.ok) throw new Error(defined.code);
	}
	for (let i = 0; i < 50; i++) {
		const id = `p${i}`;
		adapter.seed({
			tenantId: "w01",
			resourceId: id,
			resource: trustedResource({ type: "project", id }, [{ type: "workspace", id: "w01" }]),
			owner: { type: "user", id: "alice" },
		});
	}
	const draft = await sharing.policies.saveDraft({
		policy: { ...policy, roles: { ...policy.roles, project_editor: policy.roles.project_viewer } },
		actor,
	});
	if (!draft.ok) throw new Error(draft.code);
	const first = await sharing.policies.previewCustomRoles({ candidate: draft.digest, limit: 50 });
	if (!first.ok) throw new Error(first.code);
	expect(first.tenants).toEqual([]);
	expect(first.nextCursor).toBeTruthy();

	const result = await review(draft.digest, ["alice", "bob", "carol", "dave", "eve"]);
	expect(result).toMatchObject({
		ok: true,
		generation: "1",
		impact: { ok: true, exhaustive: false, summary: { pairsEvaluated: 200 } },
		customRoles: {
			ok: true,
			tenants: [
				{
					tenantId: "w51",
					roles: [{ name: "custom:reviewer", permissions: { lost: ["project:update"] } }],
				},
			],
		},
	});
});

test("a refused diff or impact preview never yields a generation to publish", async () => {
	const { digest } = sharing.current();
	expect(await review(`sha256:${"0".repeat(64)}`, ["alice"])).toEqual({
		ok: false,
		code: "VERSION_NOT_FOUND",
	});
	expect(await review(digest, [""])).toEqual({ ok: false, code: "INVALID_PREVIEW_INPUT" });
	for (const ids of [[], Array<string>(21).fill("alice")]) {
		expect(await review(digest, ids)).toEqual({ ok: false, code: "PREVIEW_TOO_LARGE" });
	}
});

test("a refusal on a continuation page stops the review", async () => {
	app.policies.previewCustomRoles = async ({ cursor }) =>
		cursor === undefined
			? { ok: true, code: "PREVIEWED", tenants: [], nextCursor: "continue" }
			: { ok: false, code: "VERSION_CORRUPT" };
	try {
		expect(await review(sharing.current().digest, ["alice"])).toEqual({
			ok: false,
			code: "VERSION_CORRUPT",
		});
	} finally {
		app.policies.previewCustomRoles = sharing.policies.previewCustomRoles;
	}
});

test("a policy change during review requires a fresh review", async () => {
	const active = sharing.current();
	let reads = 0;
	app.refresh = async () => (++reads === 1 ? active : { ...active, generation: "2" });
	try {
		expect(await review(active.digest, ["alice"])).toEqual({
			ok: false,
			code: "GENERATION_CONFLICT",
		});
	} finally {
		app.refresh = sharing.refresh;
	}
});
