/**
 * Track 2B type-surface checks, compiled by `bun run typecheck:tests` (never executed). The public
 * `RolebookActions` and React types are unchanged; `authClient.rolebook` is the extension, whose
 * `refreshScope()` takes no argument; old clients and fakes typed as `RolebookActions` still fit everywhere.
 */
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import type { ScopeState } from "../src/client/index.js";
import { createScopeController, rolebookClient } from "../src/client/index.js";
import {
	actionsIdentity,
	type RolebookTenancyActions,
	tenancyActionsOf,
} from "../src/client/tenancy-client.js";
import type { RolebookActions } from "../src/client/transport.js";
import type { RolebookSharingProviderProps } from "../src/react/index.js";

export function tenancySurface() {
	const client = createAuthClient({ plugins: [organizationClient(), rolebookClient()] });
	// Publish 1: the client's own actions are the extension, typed with refreshScope().
	client.rolebook.refreshScope();
	// @ts-expect-error refreshScope takes no workspace or tenant on the public actions either
	client.rolebook.refreshScope("workspace_20");
	const extended: RolebookTenancyActions | undefined = tenancyActionsOf(client);
	extended?.refreshScope();
	// @ts-expect-error refreshScope takes no workspace or tenant
	extended?.refreshScope("workspace_20");
	// @ts-expect-error refreshScope takes no selector object either
	extended?.refreshScope({ tenantId: "workspace_20" });
	const returned: () => void = extended ? extended.refreshScope : () => {};
	void returned;
	// The extension is a RolebookActions, so it fits wherever the old actions do.
	if (extended) {
		const asActions: RolebookActions = extended;
		createScopeController({ rolebook: asActions });
		createScopeController({ rolebook: extended });
	}
	// An old client or fake typed as RolebookActions still fits the controller and the provider.
	const fake: RolebookActions = {
		fetchScope: async () => ({ kind: "signed_out" }),
		sharingClientFor: () => {
			throw new Error("unused");
		},
		register: () => () => {},
	};
	createScopeController({ rolebook: fake });
	const identity: object = actionsIdentity(fake);
	void identity;
	const props: Pick<RolebookSharingProviderProps, "authClient" | "noActiveOrganization"> = {
		authClient: { rolebook: fake },
		noActiveOrganization: null,
	};
	void props;
	// @ts-expect-error a fake without the extension is not a RolebookTenancyActions
	const notExtended: RolebookTenancyActions = fake;
	void notExtended;
}

/** The scope state discriminants and the compatibility spelling are unchanged. */
export function stateSurface(state: ScopeState): string {
	switch (state.status) {
		case "inert":
		case "signed_out":
		case "no_active_organization":
			return state.status;
		case "verifying":
			return `${state.epoch}:${state.previous?.server.tenant ?? ""}`;
		case "ready":
			return `${state.server.actor}:${state.server.tenant}:${state.server.policy}`;
		case "unavailable":
			return state.code;
		default: {
			const never: never = state;
			return never;
		}
	}
}

// @ts-expect-error there is no tenancy-specific status such as no_active_workspace
export const noActiveWorkspace: ScopeState["status"] = "no_active_workspace";
