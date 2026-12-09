import type {
	WireAccessMember,
	WireAuditEvent,
	WireDetailedAccessMember,
	WireDetailedPendingInvitation,
	WireOwnership,
	WirePendingInvitation,
} from "@rolebook/http";
import type { ResourceKey } from "@rolebook/sharing";

export type ClientAccessMember<TRole extends string = string> = Omit<
	WireAccessMember<TRole>,
	"createdAt" | "expiresAt"
> & { readonly createdAt: Date; readonly expiresAt?: Date };

export type ClientPendingInvitation<TRole extends string = string> = Omit<
	WirePendingInvitation<TRole>,
	"expiresAt" | "membershipExpiresAt" | "createdAt"
> & { readonly expiresAt: Date; readonly membershipExpiresAt?: Date; readonly createdAt: Date };

export type ClientOwnership = Omit<WireOwnership, "createdAt"> & { readonly createdAt: Date };

export interface ClientAccessDescription<
	TRole extends string = string,
	TType extends string = string,
> {
	readonly resource: ResourceKey<TType>;
	readonly sharingRevision: string;
	readonly owner: ClientOwnership;
	readonly members: readonly ClientAccessMember<TRole>[];
	readonly invitations?: readonly ClientPendingInvitation<TRole>[];
}

export type ClientAccessDescriptionResult<
	TRole extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: ClientAccessDescription<TRole, TType>;
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

export type ClientDetailedAccessMember<TRole extends string = string> = Omit<
	WireDetailedAccessMember<TRole>,
	"createdAt" | "expiresAt"
> & { readonly createdAt: Date; readonly expiresAt?: Date };

export type ClientDetailedPendingInvitation<TRole extends string = string> = Omit<
	WireDetailedPendingInvitation<TRole>,
	"expiresAt" | "membershipExpiresAt" | "createdAt"
> & { readonly expiresAt: Date; readonly membershipExpiresAt?: Date; readonly createdAt: Date };

/** The direct description `describeAccessDetails` returns: rows may flag an unavailable role. */
export interface ClientDetailedAccessDescription<
	TRole extends string = string,
	TType extends string = string,
> {
	readonly resource: ResourceKey<TType>;
	readonly sharingRevision: string;
	readonly owner: ClientOwnership;
	readonly members: readonly ClientDetailedAccessMember<TRole>[];
	readonly invitations?: readonly ClientDetailedPendingInvitation<TRole>[];
}

export type ClientAccessDescriptionDetailsResult<
	TRole extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: {
				readonly direct: ClientDetailedAccessDescription<TRole, TType>;
				readonly inherited: readonly import("@rolebook/sharing").InheritedAccessMember[];
			};
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

export type ClientInheritedAccessDescriptionResult<
	TRole extends string = string,
	TType extends string = string,
> =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly access: {
				readonly direct: ClientAccessDescription<TRole, TType>;
				readonly inherited: readonly import("@rolebook/sharing").InheritedAccessMember[];
			};
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

export type ClientAuditEvent = Omit<WireAuditEvent, "occurredAt"> & { readonly occurredAt: Date };

export interface ClientAuditHistoryPage<TType extends string = string> {
	readonly resource: ResourceKey<TType>;
	readonly events: readonly ClientAuditEvent[];
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

export type ClientAuditHistoryResult<TType extends string = string> =
	| { readonly ok: true; readonly code: "LISTED"; readonly page: ClientAuditHistoryPage<TType> }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };
