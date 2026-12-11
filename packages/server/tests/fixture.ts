import { definePolicy, trustedResource } from "@rolebook/core";
import {
	type CreateSharingOptions,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type MemorySharingAdapter,
	type ResourceSharing,
	type SharingResourceConfigurations,
	type TenantContext,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";

export const TENANT = "tenant_a";
export const OTHER_TENANT = "tenant_b";
export const START = new Date("2025-01-01T00:00:00.000Z");
export const owner = { type: "user", id: "owner" };
export const editor = { type: "user", id: "editor" };
export const viewer = { type: "user", id: "viewer" };
export const invitee = { type: "user", id: "invitee" };
export const outsider = { type: "user", id: "outsider" };
export const project = { type: "project", id: "project_1" };
export const project2 = { type: "project", id: "project_2" };

const ELIGIBLE = new Set(["owner", "editor", "viewer", "invitee"]);

function eligible(
	tenantId: string,
	subject: { readonly type: string; readonly id: string },
): boolean {
	return tenantId === TENANT && subject.type === "user" && ELIGIBLE.has(subject.id);
}

function emailOf(id: string): string {
	return `${id}@example.test`;
}

class Clock {
	private value = new Date(START);

	now(): Date {
		return new Date(this.value);
	}

	set(value: Date): void {
		this.value = new Date(value);
	}
}

class Ids {
	private sequence = 0;

	next(): string {
		this.sequence += 1;
		return `id_${this.sequence}`;
	}
}

class Identity implements TenantIdentityAdapter {
	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}): Promise<TenantPrincipal> {
		return this.principal(input);
	}

	/**
	 * Strict listing pages on the memory adapter capture the actor synchronously in the snapshot's
	 * turn. This in-process identity is static, so its synchronous answer is its complete answer.
	 */
	capturePagePrincipal(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}) {
		return { principal: this.principal(input), expiryDependencies: [] };
	}

	private principal(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}): TenantPrincipal {
		return Object.freeze({
			eligible: eligible(input.tenantId, input.subject),
			subject: Object.freeze({
				type: input.subject.type,
				id: input.subject.id,
				attributes: Object.freeze({ email: emailOf(input.subject.id) }),
			}),
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: Object.freeze([]),
		});
	}

	async matchesInvitationRecipient(
		input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
	): Promise<boolean> {
		return input.recipient.type === "subject"
			? input.recipient.subject.type === input.principal.subject.type &&
					input.recipient.subject.id === input.principal.subject.id
			: input.principal.subject.attributes?.email === input.recipient.email;
	}
}

const policy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_editor: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});

/** Optional settings. `inspection` enables `TenantSharing.explain` on the fixture instance. */
export interface FixtureOptions {
	readonly allowLeave?: boolean;
	readonly inspection?: CreateSharingOptions<SharingResourceConfigurations>["inspection"];
}

export function createFixture(options: FixtureOptions = {}): {
	sharing: ResourceSharing<SharingResourceConfigurations>;
	adapter: MemorySharingAdapter;
	setNow(date: Date): void;
	context(actor: { readonly type: string; readonly id: string }, tenantId?: string): TenantContext;
} {
	const clock = new Clock();
	let issued = 0;
	const memory = createMemorySharingAdapter({
		clock,
		fenceEligibleSubjects: ({ tenantId, subjects }) =>
			subjects.every((subject) => eligible(tenantId, subject)),
		// Strict pages read the same time-free rule as evidence.
		readEligibleSubjects: ({ tenantId, subjects }) => ({
			eligible: subjects.every((subject) => eligible(tenantId, subject)),
			expiryDependencies: [],
		}),
		fenceInvitationRecipient: ({ recipient, subject, tenantId }) =>
			tenantId === TENANT &&
			(recipient.type === "subject"
				? recipient.subject.type === subject.type && recipient.subject.id === subject.id
				: recipient.email === emailOf(subject.id)),
	});
	// createMemorySharingAdapter freezes its result. A shallow copy keeps the same methods and
	// lets a test replace listCandidates, which the HTTP suite does to force an adapter fault.
	const adapter: MemorySharingAdapter = { ...memory };
	const definition = defineSharing({
		policy,
		resources: {
			project: {
				allowLeave: options.allowLeave ?? false,
				memberRoles: { editor: "project_editor", viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: {
					read: "project:read",
					manage_members: "project:manage_members",
					manage_invitations: "project:manage_invitations",
					transfer_ownership: "project:transfer_ownership",
				},
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:transfer_ownership",
				},
				adapter,
			},
		},
	});
	const sharing = createSharing<SharingResourceConfigurations>({
		definition,
		identity: new Identity(),
		invitationTokens: {
			issue: () => {
				issued += 1;
				const secret = `secret_${issued}`;
				return { secret, digest: `digest:${secret}` };
			},
			digest: (secret) => `digest:${secret}`,
		},
		clock,
		ids: new Ids(),
		...(options.inspection === undefined ? {} : { inspection: options.inspection }),
	});
	const resource = (id: string) =>
		trustedResource({ type: "project", id }, [], { visibility: "private" });
	adapter.seed({
		tenantId: TENANT,
		resourceId: project.id,
		resource: resource(project.id),
		owner,
		createdAt: START,
		memberships: [
			{ subject: editor, role: "editor", expiresAt: new Date("2025-02-01T00:00:00.000Z") },
			{ subject: viewer, role: "viewer" },
		],
	});
	adapter.seed({
		tenantId: TENANT,
		resourceId: project2.id,
		resource: resource(project2.id),
		owner,
		createdAt: START,
	});
	return {
		sharing,
		adapter,
		setNow: (date) => clock.set(date),
		context: (actor, tenantId = TENANT) => ({ tenantId, actor }),
	};
}
