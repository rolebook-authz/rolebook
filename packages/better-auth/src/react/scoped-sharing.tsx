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

/**
 * The rejection of a read from a closed view, and what its invitation delivery throws. It is the
 * client's ordinary `UNEXPECTED_RESPONSE` error (status 0, nothing was sent), with its own class
 * so `useCan` can tell a read closed by scope verification from a real failure.
 */
export class ViewClosedError extends SharingHttpError {
	constructor() {
		super(0, "UNEXPECTED_RESPONSE", "view closed");
		this.name = "ViewClosedError";
	}
}

function closedRead(): Promise<never> {
	return Promise.reject(new ViewClosedError());
}

export interface ScopedSharingProps {
	readonly composed: SharingScope;
	readonly serverClient: RolebookSharingClient;
	readonly kitProps: Omit<SharingProviderProps, "client" | "scope">;
	/**
	 * Whether the scope controller shows, right now, the exact ready scope and Sharing client this
	 * view is bound to. Read synchronously on every call, so the view closes the moment a scope
	 * read starts or the scope changes, before React commits (or cleans up) anything.
	 */
	readonly isLiveReady: () => boolean;
}

/**
 * One kit view for one view identity. Keyed by that identity, so any change of actor, tenant,
 * policy or application context unmounts it. Its gate is open from render; only this fiber's own
 * layout effect writes it: cleanup closes it (a real unmount has no later setup, so it stays
 * closed), and setup reopens it for a Strict Mode replay or an Offscreen show of this still-mounted
 * fiber. The view is also closed whenever `isLiveReady()` is false: while its scope is being
 * verified, and once the controller shows another scope or client. Closed reads reject before any
 * request; `execute` is passed through unchanged (a durable write in flight still completes); a
 * closed view's invitation delivery throws, which the kit records as a failed delivery.
 */
export function ScopedSharing({
	composed,
	serverClient,
	kitProps,
	isLiveReady,
}: ScopedSharingProps): ReactNode {
	const [gate] = useState(() => ({ closed: false }));

	useLayoutEffect(() => {
		gate.closed = false;
		return () => {
			gate.closed = true;
		};
	}, [gate]);

	const client = useMemo<SharingKitClient>(() => {
		const open = () => !gate.closed && isLiveReady();
		return {
			describeAccess: (input) => (open() ? serverClient.describeAccess(input) : closedRead()),
			// The optional description reads are forwarded only when the server client offers
			// them, under the same closed-view gate as every other read.
			...(typeof serverClient.describeAccessDetails === "function"
				? {
						describeAccessDetails: (input: { readonly resource: SharingResource }) =>
							open() ? serverClient.describeAccessDetails(input) : closedRead(),
					}
				: {}),
			...(typeof serverClient.describeInheritedAccess === "function"
				? {
						describeInheritedAccess: (input: { readonly resource: SharingResource }) =>
							open() ? serverClient.describeInheritedAccess(input) : closedRead(),
					}
				: {}),
			permissions: (input) => (open() ? serverClient.permissions(input) : closedRead()),
			auditHistory: (input) => (open() ? serverClient.auditHistory(input) : closedRead()),
			execute: (command) => serverClient.execute(command as never),
		};
	}, [gate, serverClient, isLiveReady]);

	const app = kitProps.onInvitationIssued;
	const onInvitationIssued = useMemo<InvitationIssuedCallback | undefined>(
		() =>
			app === undefined
				? undefined
				: (issued) => {
						if (gate.closed || !isLiveReady()) throw new ViewClosedError();
						return app(issued);
					},
		[gate, app, isLiveReady],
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
