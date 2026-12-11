import type { ClientAuditEvent } from "@rolebook/client";
import { type ReactNode, useEffect, useId, useRef } from "react";
import type { SharingMessageKey } from "../core/messages.js";
import { DEFAULT_MESSAGES } from "../core/messages.js";
import type { SharingResource } from "../core/scope.js";
import { focusLost } from "./a11y.js";
import { useSharingContext } from "./context.js";
import { useAuditLog, useSharingAccess } from "./hooks.js";
import { ActionButton, useViewKey } from "./view.js";

export interface AuditLogProps {
	readonly resource: SharingResource;
	/** Events per page, 1 to 100. Default 20. */
	readonly pageSize?: number;
}

/**
 * The resource's audit history, newest first, a page at a time. After "Load older activity", focus
 * moves to the first newly loaded event so keyboard users continue where the list grew. When no
 * event was added and the button went away (the history ended, or the read failed), focus moves to
 * the list, else the heading, instead of falling to the document body. The body is
 * keyed by the view identity (actor, tenant, policy, context, resource): a change of any part
 * starts a new, empty history, so another view's events are never rendered, not even for one
 * commit before the new read starts.
 */
export function AuditLog(props: AuditLogProps): ReactNode {
	return <AuditLogView key={useViewKey(props.resource)} {...props} />;
}

function AuditLogView(props: AuditLogProps): ReactNode {
	const { t, describeSubject } = useSharingContext();
	const { state, loadMore, reload } = useAuditLog(props.resource, props.pageSize ?? 20);
	const headingId = useId();
	const section = useRef<HTMLElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const list = useRef<HTMLOListElement>(null);
	const firstNew = useRef<HTMLLIElement>(null);
	const focusIndex = useRef<number | undefined>(undefined);
	// The event that last took focus keeps `tabIndex=-1`, so it stays focusable while focused.
	const anchor = useRef<string | undefined>(undefined);
	const events = state.status === "ready" || state.status === "unavailable" ? state.events : [];
	const settled = state.status !== "loading" && !(state.status === "ready" && state.loadingMore);
	// Read again from the newest page whenever the cached access description moves to another
	// sharing revision (after a mutation here or a re-read), so the history never lags behind.
	const { state: access } = useSharingAccess(props.resource);
	const revision =
		access.status === "fresh" || access.status === "stale"
			? access.access.sharingRevision
			: undefined;
	const seenRevision = useRef(revision);
	useEffect(() => {
		if (revision === undefined) return;
		if (seenRevision.current !== undefined && seenRevision.current !== revision) {
			focusIndex.current = undefined;
			reload();
		}
		seenRevision.current = revision;
	}, [revision, reload]);

	useEffect(() => {
		const index = focusIndex.current;
		if (index === undefined || !settled) return;
		focusIndex.current = undefined;
		const active = typeof document === "undefined" ? null : document.activeElement;
		const stillHere =
			focusLost() || (active !== null && section.current?.contains(active) === true);
		if (!stillHere) return;
		if (events.length > index) {
			anchor.current = events[index]?.id;
			firstNew.current?.focus();
			return;
		}
		if (focusLost()) (list.current ?? heading.current)?.focus();
	}, [events.length, settled]);

	const describe = (event: ClientAuditEvent) => {
		const actionKey = `audit.action.${event.action}`;
		const action = t(
			(Object.hasOwn(DEFAULT_MESSAGES, actionKey)
				? actionKey
				: "audit.action.unknown") as SharingMessageKey,
		);
		return t("audit.event", {
			actor: describeSubject(event.actor),
			action,
			subject:
				event.action === "member.left" || event.subject === undefined
					? ""
					: t("audit.subject", { subject: describeSubject(event.subject) }),
		});
	};

	return (
		<section
			ref={section}
			aria-labelledby={headingId}
			aria-busy={state.status === "loading"}
			data-rolebook-audit=""
		>
			<h2 id={headingId} ref={heading} tabIndex={-1}>
				{t("audit.title")}
			</h2>
			{state.status === "loading" ? <output>{t("audit.loading")}</output> : null}
			{state.status === "denied" ? <p>{t("audit.denied")}</p> : null}
			{state.status === "unavailable" ? (
				<div role="alert">
					<p>{t("audit.unavailable")}</p>
					<button type="button" onClick={reload}>
						{t("access.retry")}
					</button>
				</div>
			) : null}
			{state.status === "ready" && events.length === 0 ? <p>{t("audit.empty")}</p> : null}
			{events.length > 0 ? (
				<ol ref={list} tabIndex={-1} aria-labelledby={headingId}>
					{events.map((event, index) => (
						<li
							key={event.id}
							ref={index === focusIndex.current ? firstNew : undefined}
							tabIndex={
								index === focusIndex.current || event.id === anchor.current ? -1 : undefined
							}
						>
							<time dateTime={event.occurredAt.toISOString()}>
								{event.occurredAt.toLocaleString()}
							</time>{" "}
							{describe(event)}
						</li>
					))}
				</ol>
			) : null}
			{state.status === "ready" && state.nextCursor !== undefined ? (
				<ActionButton
					unavailable={state.loadingMore}
					onActivate={() => {
						focusIndex.current = events.length;
						loadMore();
					}}
				>
					{t("audit.loadMore")}
				</ActionButton>
			) : null}
		</section>
	);
}
