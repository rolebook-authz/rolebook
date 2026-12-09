import { SharingHttpError } from "@rolebook/client";
import {
	type InvitationIssuedCallback,
	type SharingKitClient,
	SharingProvider,
	type SharingProviderProps,
	type SharingResource,
	type SharingScope,
} from "@rolebook/react";
import { type ReactNode, useLayoutEffect, useMemo, useState } from "react";
import type { RolebookSharingClient } from "../client/transport.js";

/** Thrown into the kit's invitation delivery when the view that issued it is closed. */
export class ViewClosedError extends Error {
	constructor() {
		super("view closed");
		this.name = "ViewClosedError";
	}
}

function closedRead(): Promise<never> {
	return Promise.reject(new SharingHttpError(0, "UNEXPECTED_RESPONSE", "view closed"));
}

export interface ScopedSharingProps {
	readonly composed: SharingScope;
	readonly serverClient: RolebookSharingClient;
	readonly kitProps: Omit<SharingProviderProps, "client" | "scope">;
}

/**
 * One kit view for one view identity. Keyed by that identity, so any change of actor, tenant,
 * policy or application context unmounts it. Its gate is open from render; only this fiber's own
 * layout effect writes it: cleanup closes it (a real unmount has no later setup, so it stays
 * closed), and setup reopens it for a Strict Mode replay or an Offscreen show of this still-mounted
 * fiber. Closed reads reject before any request; `execute` is passed through unchanged; a closed
 * view's invitation delivery throws, which the kit records as a failed delivery.
 */
export function ScopedSharing({ composed, serverClient, kitProps }: ScopedSharingProps): ReactNode {
	const [gate] = useState(() => ({ closed: false }));

	useLayoutEffect(() => {
		gate.closed = false;
		return () => {
			gate.closed = true;
		};
	}, [gate]);

	const client = useMemo<SharingKitClient>(
		() => ({
			describeAccess: (input) => (gate.closed ? closedRead() : serverClient.describeAccess(input)),
			// The optional description reads are forwarded only when the server client offers
			// them, under the same closed-view gate as every other read.
			...(typeof serverClient.describeAccessDetails === "function"
				? {
						describeAccessDetails: (input: { readonly resource: SharingResource }) =>
							gate.closed ? closedRead() : serverClient.describeAccessDetails(input),
					}
				: {}),
			...(typeof serverClient.describeInheritedAccess === "function"
				? {
						describeInheritedAccess: (input: { readonly resource: SharingResource }) =>
							gate.closed ? closedRead() : serverClient.describeInheritedAccess(input),
					}
				: {}),
			permissions: (input) => (gate.closed ? closedRead() : serverClient.permissions(input)),
			auditHistory: (input) => (gate.closed ? closedRead() : serverClient.auditHistory(input)),
			execute: (command) => serverClient.execute(command as never),
		}),
		[gate, serverClient],
	);

	const app = kitProps.onInvitationIssued;
	const onInvitationIssued = useMemo<InvitationIssuedCallback | undefined>(
		() =>
			app === undefined
				? undefined
				: (issued) => {
						if (gate.closed) throw new ViewClosedError();
						return app(issued);
					},
		[gate, app],
	);

	const { onInvitationIssued: _app, ...rest } = kitProps;
	return (
		<SharingProvider
			{...rest}
			client={client}
			scope={composed}
			{...(onInvitationIssued === undefined ? {} : { onInvitationIssued })}
		/>
	);
}
