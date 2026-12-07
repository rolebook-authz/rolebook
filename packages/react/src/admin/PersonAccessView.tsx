import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type { AdminFormatter, AdminMessageKey, AdminMessages } from "./messages.js";
import { subjectAccessPage } from "./parse.js";
import {
	AdminButton,
	Failure,
	focusLost,
	invoke,
	refLabel,
	useAdminText,
	useGeneration,
} from "./shared.js";
import type {
	AdminRef,
	PersonAccessTransport,
	SubjectAccessItem,
	SubjectAccessReason,
} from "./types.js";

export interface PersonAccessViewProps {
	readonly transport: PersonAccessTransport;
	/** The person (subject) whose access is shown. */
	readonly subject: AdminRef;
	/** The resource type listed. */
	readonly type: string;
	/** Entries per page, 1 to 100. Default 25. */
	readonly pageSize?: number;
	/** Display label for the subject. Default `type:id`. */
	readonly subjectLabel?: string;
	readonly messages?: Partial<AdminMessages>;
}

type State =
	| { readonly kind: "loading" }
	| { readonly kind: "failed"; readonly key: AdminMessageKey }
	| {
			readonly kind: "ready";
			readonly eligible: boolean | undefined;
			readonly items: readonly SubjectAccessItem[];
			readonly nextCursor: string | undefined;
			readonly loadingMore: boolean;
			readonly moreFailed: AdminMessageKey | undefined;
	  };

/**
 * What one person can do on resources of one type (`access.forPerson`), a page at a time, with
 * their tenant membership, the allowed and refused actions per resource, and why they hold access.
 *
 * UI only: the server decides which entries the inspecting actor may see and authorizes every
 * read; nothing here grants or checks anything. Membership is shown as unknown when the server
 * leaves it out (absent is never "eligible"), and an empty page with unknown membership is not
 * shown as "no access". A failed or unreadable page renders an explicit error. Changing the
 * subject, type or transport starts a new list.
 */
export function PersonAccessView(props: PersonAccessViewProps): ReactNode {
	const key = JSON.stringify([props.subject.type, props.subject.id, props.type]);
	return <PersonAccessBody key={key} {...props} />;
}

function PersonAccessBody(props: PersonAccessViewProps): ReactNode {
	const t = useAdminText(props.messages);
	const { transport, subject, type } = props;
	const pageSize =
		Number.isInteger(props.pageSize) &&
		(props.pageSize as number) >= 1 &&
		(props.pageSize as number) <= 100
			? (props.pageSize as number)
			: 25;
	const headingId = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const restoreFocus = useRef(false);
	const [state, setState] = useState<State>({ kind: "loading" });
	const next = useGeneration();

	useEffect(() => {
		if (!restoreFocus.current || state.kind !== "ready" || state.nextCursor !== undefined) return;
		restoreFocus.current = false;
		if (focusLost()) heading.current?.focus();
	}, [state]);

	const load = useCallback(() => {
		const live = next();
		setState({ kind: "loading" });
		const target = { type: subject.type, id: subject.id };
		invoke(() => transport.forPerson({ subject: target, type, limit: pageSize })).then(
			(answer) => {
				if (!live()) return;
				const page = subjectAccessPage(answer, target);
				setState(
					page === undefined
						? { kind: "failed", key: "admin.malformed" }
						: {
								kind: "ready",
								eligible: page.subjectEligible,
								items: page.items,
								nextCursor: page.nextCursor,
								loadingMore: false,
								moreFailed: undefined,
							},
				);
			},
			() => {
				if (live()) setState({ kind: "failed", key: "admin.unavailable" });
			},
		);
	}, [transport, subject.type, subject.id, type, pageSize, next]);

	useEffect(load, [load]);

	const loadMore = (cursor: string, previous: readonly SubjectAccessItem[]) => {
		const live = next();
		const target = { type: subject.type, id: subject.id };
		setState((current) =>
			current.kind === "ready" ? { ...current, loadingMore: true, moreFailed: undefined } : current,
		);
		const failMore = (key: AdminMessageKey) => {
			setState((current) =>
				current.kind === "ready" ? { ...current, loadingMore: false, moreFailed: key } : current,
			);
		};
		invoke(() => transport.forPerson({ subject: target, type, limit: pageSize, cursor })).then(
			(answer) => {
				if (!live()) return;
				const page = subjectAccessPage(answer, target);
				if (page === undefined) {
					failMore("admin.malformed");
					return;
				}
				if (page.nextCursor === undefined) restoreFocus.current = true;
				setState({
					kind: "ready",
					// Membership comes from the subject's own snapshot; a later page that cannot say
					// makes it unknown rather than keeping an older answer.
					eligible: page.subjectEligible,
					items: [...previous, ...page.items],
					nextCursor: page.nextCursor,
					loadingMore: false,
					moreFailed: undefined,
				});
			},
			() => {
				if (live()) failMore("admin.unavailable");
			},
		);
	};

	const subjectText = props.subjectLabel ?? refLabel(subject);
	const eligibility =
		state.kind !== "ready"
			? undefined
			: state.eligible === true
				? t("person.eligible")
				: state.eligible === false
					? t("person.ineligible")
					: t("person.eligibilityUnknown");

	return (
		<section
			aria-labelledby={headingId}
			aria-busy={state.kind === "loading"}
			data-rolebook-person-access=""
		>
			<h2 id={headingId} ref={heading} tabIndex={-1}>
				{t("person.title", { subject: subjectText })}
			</h2>
			<p>{t("admin.serverDecides")}</p>
			{state.kind === "loading" ? <output>{t("admin.loading")}</output> : null}
			{state.kind === "failed" ? (
				<Failure text={t(state.key)} retry={load} retryLabel={t("admin.retry")} />
			) : null}
			{state.kind === "ready" ? (
				<>
					<dl>
						<dt>{t("person.eligibility")}</dt>
						<dd data-eligibility={String(state.eligible ?? "unknown")}>{eligibility}</dd>
					</dl>
					{state.items.length === 0 ? (
						<p>{state.eligible === true ? t("person.empty") : t("person.emptyUnknown")}</p>
					) : (
						<table>
							<caption>{t("person.caption", { type })}</caption>
							<thead>
								<tr>
									<th scope="col">{t("person.resource")}</th>
									<th scope="col">{t("person.allowed")}</th>
									<th scope="col">{t("person.notAllowed")}</th>
									<th scope="col">{t("person.reasons")}</th>
								</tr>
							</thead>
							<tbody>
								{state.items.map((item) => (
									<AccessRow
										key={`${item.resource.type}\u0000${item.resource.id}`}
										item={item}
										t={t}
									/>
								))}
							</tbody>
						</table>
					)}
					{state.moreFailed === undefined ? null : (
						<Failure text={t(state.moreFailed)} retryLabel={t("admin.retry")} />
					)}
					{state.nextCursor === undefined ? null : (
						<AdminButton
							unavailable={state.loadingMore}
							onActivate={() => loadMore(state.nextCursor as string, state.items)}
						>
							{t("admin.loadMore")}
						</AdminButton>
					)}
				</>
			) : null}
		</section>
	);
}

function AccessRow(props: {
	readonly item: SubjectAccessItem;
	readonly t: AdminFormatter;
}): ReactNode {
	const { item, t } = props;
	const actions = Object.keys(item.allowed).sort();
	const allowed = actions.filter((action) => item.allowed[action] === true);
	const refused = actions.filter((action) => item.allowed[action] === false);
	const names = (values: readonly string[]) =>
		values.length === 0 ? t("person.none") : values.join(", ");
	return (
		<tr>
			<th scope="row">{refLabel(item.resource)}</th>
			<td>{names(allowed)}</td>
			<td>{names(refused)}</td>
			<td>
				{item.reasons.length === 0 ? (
					t("person.none")
				) : (
					<ul>
						{item.reasons.map((reason, index) => (
							// Reasons have no identity of their own; their order is the server's.
							<li key={index}>{reasonText(t, reason)}</li>
						))}
					</ul>
				)}
			</td>
		</tr>
	);
}

function reasonText(t: AdminFormatter, reason: SubjectAccessReason): string {
	if (reason.kind === "owner") return t("person.reason.owner");
	if (reason.kind === "other") return t("person.reason.other");
	if (reason.expiresAt === undefined) return t("person.reason.member", { role: reason.role });
	const until = new Date(reason.expiresAt).toLocaleString();
	return t("person.reason.memberUntil", { role: reason.role, until });
}
