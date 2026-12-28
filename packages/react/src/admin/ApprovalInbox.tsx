import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { AdminFormatter, AdminMessageKey, AdminMessages } from "./messages.js";
import { governancePage, governanceStatus, guardrailHold, list, record } from "./parse.js";
import {
	AdminButton,
	Failure,
	invoke,
	refLabel,
	Time,
	useAdminText,
	useFocusWhenLost,
	useGeneration,
	useMounted,
	useRegions,
} from "./shared.js";
import type {
	GovernanceInboxTransport,
	GovernancePublicStatus,
	GovernanceRequestSummary,
	GuardrailHold,
	GuardrailHoldTransport,
} from "./types.js";

export interface ApprovalInboxProps {
	/** Governance quorum requests. Without it, the quorum tab says it is not connected. */
	readonly governance?: GovernanceInboxTransport;
	/** Guardrail approval holds. Without it, the holds tab says it is not connected. */
	readonly holds?: GuardrailHoldTransport;
	/** Quorum requests per page, 1 to 100. Default 25. */
	readonly pageSize?: number;
	/** The tab shown first. Default `"quorum"`. */
	readonly initialTab?: "quorum" | "holds";
	readonly messages?: Partial<AdminMessages>;
}

type Tab = "quorum" | "holds";
const TABS: readonly Tab[] = ["quorum", "holds"];

/**
 * An approvals inbox with two distinct tabs: governance quorum requests and guardrail approval
 * holds. The two are different lifecycles and are never merged: a quorum request counts approvals
 * toward a threshold and is applied once (approve, reject, cancel, apply), while a guardrail hold
 * is answered once and an approval becomes a grant the subject may repeat until it expires
 * (approve, reject, cancel). Each has its own status vocabulary.
 *
 * UI only: the server authorizes every listing and every action, and this component never
 * enforces anything. Actions are offered by status alone; the server may still refuse them, and
 * its answer is announced. A missing transport, a failed read and an unreadable answer each
 * render an explicit unavailable state, never an empty inbox.
 */
export function ApprovalInbox(props: ApprovalInboxProps): ReactNode {
	const t = useAdminText(props.messages);
	const baseId = useId();
	const headingId = `${baseId}-heading`;
	const [active, setActive] = useState<Tab>(props.initialTab === "holds" ? "holds" : "quorum");
	const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({ quorum: null, holds: null });

	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		const index = TABS.indexOf(active);
		let next: Tab | undefined;
		if (event.key === "ArrowRight") next = TABS[(index + 1) % TABS.length];
		else if (event.key === "ArrowLeft") next = TABS[(index + TABS.length - 1) % TABS.length];
		else if (event.key === "Home") next = TABS[0];
		else if (event.key === "End") next = TABS[TABS.length - 1];
		if (next === undefined) return;
		event.preventDefault();
		setActive(next);
		tabRefs.current[next]?.focus();
	};

	const tabLabel: Record<Tab, AdminMessageKey> = {
		quorum: "inbox.tab.quorum",
		holds: "inbox.tab.holds",
	};

	return (
		<section aria-labelledby={headingId} data-rolebook-approval-inbox="">
			<h2 id={headingId}>{t("inbox.title")}</h2>
			<p>{t("admin.serverDecides")}</p>
			<div role="tablist" aria-label={t("inbox.tabs")}>
				{TABS.map((tab) => (
					<button
						key={tab}
						type="button"
						role="tab"
						id={`${baseId}-tab-${tab}`}
						aria-selected={active === tab}
						aria-controls={`${baseId}-panel-${tab}`}
						tabIndex={active === tab ? 0 : -1}
						ref={(node) => {
							tabRefs.current[tab] = node;
						}}
						onClick={() => setActive(tab)}
						onKeyDown={onKeyDown}
					>
						{t(tabLabel[tab])}
					</button>
				))}
			</div>
			{TABS.map((tab) => (
				<div
					key={tab}
					role="tabpanel"
					id={`${baseId}-panel-${tab}`}
					aria-labelledby={`${baseId}-tab-${tab}`}
					tabIndex={0}
					hidden={active !== tab}
				>
					{tab === "quorum" ? (
						props.governance === undefined ? (
							<p>{t("admin.notConfigured")}</p>
						) : (
							<QuorumPanel
								transport={props.governance}
								pageSize={pageSizeOf(props.pageSize)}
								t={t}
							/>
						)
					) : props.holds === undefined ? (
						<p>{t("admin.notConfigured")}</p>
					) : (
						<HoldsPanel transport={props.holds} t={t} />
					)}
				</div>
			))}
		</section>
	);
}

function pageSizeOf(value: number | undefined): number {
	return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 100
		? (value as number)
		: 25;
}

type QuorumState =
	| { readonly kind: "loading" }
	| { readonly kind: "failed"; readonly key: AdminMessageKey }
	| {
			readonly kind: "ready";
			readonly items: readonly GovernanceRequestSummary[];
			readonly nextCursor: string | undefined;
			readonly incomplete: boolean;
			readonly loadingMore: boolean;
			readonly moreFailed: AdminMessageKey | undefined;
	  };

const REFUSALS: ReadonlySet<GovernancePublicStatus> = new Set([
	"REFUSED",
	"UNAVAILABLE",
	"UNKNOWN_REQUEST",
]);

type QuorumAction = "approve" | "reject" | "cancel" | "apply";

/** Actions offered by status alone. The server decides whether the caller may take them. */
function quorumActions(status: GovernancePublicStatus): readonly QuorumAction[] {
	if (status === "PENDING") return ["approve", "reject", "cancel"];
	if (status === "APPROVED") return ["apply", "cancel"];
	return [];
}

function QuorumPanel(props: {
	readonly transport: GovernanceInboxTransport;
	readonly pageSize: number;
	readonly t: AdminFormatter;
}): ReactNode {
	const { transport, pageSize, t } = props;
	const [state, setState] = useState<QuorumState>({ kind: "loading" });
	const [busy, setBusy] = useState(false);
	const next = useGeneration();
	const { announce, regions } = useRegions();
	const container = useRef<HTMLDivElement>(null);
	const mounted = useMounted();
	const keepFocus = useFocusWhenLost(container, state);

	const load = useCallback(() => {
		const live = next();
		setState({ kind: "loading" });
		invoke(() => transport.listRequests({ limit: pageSize })).then(
			(answer) => {
				if (!live()) return;
				const page = governancePage(answer);
				if (page === undefined) setState({ kind: "failed", key: "admin.malformed" });
				else if (page === "UNAVAILABLE")
					setState({ kind: "failed", key: "inbox.quorum.unavailable" });
				else setState({ kind: "ready", ...page, loadingMore: false, moreFailed: undefined });
			},
			() => {
				if (live()) setState({ kind: "failed", key: "admin.unavailable" });
			},
		);
	}, [transport, pageSize, next]);

	// An action that outlives its transport reloads through the current one.
	const reload = useRef(load);
	useEffect(() => {
		reload.current = load;
		load();
	}, [load]);

	const loadMore = (cursor: string, items: readonly GovernanceRequestSummary[]) => {
		const live = next();
		setState((current) =>
			current.kind === "ready" ? { ...current, loadingMore: true, moreFailed: undefined } : current,
		);
		const failMore = (key: AdminMessageKey) =>
			setState((current) =>
				current.kind === "ready" ? { ...current, loadingMore: false, moreFailed: key } : current,
			);
		invoke(() => transport.listRequests({ cursor, limit: pageSize })).then(
			(answer) => {
				if (!live()) return;
				const page = governancePage(answer);
				if (page === undefined) failMore("admin.malformed");
				else if (page === "UNAVAILABLE") failMore("inbox.quorum.unavailable");
				else
					setState({
						kind: "ready",
						items: [...items, ...page.items],
						nextCursor: page.nextCursor,
						incomplete: page.incomplete,
						loadingMore: false,
						moreFailed: undefined,
					});
			},
			() => {
				if (live()) failMore("admin.unavailable");
			},
		);
	};

	const act = (action: QuorumAction, item: GovernanceRequestSummary) => {
		const run = transport[action];
		if (run === undefined || busy) return;
		setBusy(true);
		const settle = (tone: "status" | "alert", text: string) => {
			if (!mounted.current) return;
			setBusy(false);
			announce(tone, text);
			reload.current();
			keepFocus();
		};
		invoke(() => run.call(transport, item.requestId)).then(
			(answer) => {
				const status = governanceStatus(record(answer)?.status);
				if (status === undefined) settle("alert", t("inbox.action.failed"));
				else if (REFUSALS.has(status))
					settle("alert", t("inbox.quorum.refused", { status: quorumStatus(t, status) }));
				else settle("status", t("inbox.quorum.outcome", { status: quorumStatus(t, status) }));
			},
			() => settle("alert", t("inbox.action.failed")),
		);
	};

	return (
		<div ref={container} tabIndex={-1} aria-busy={state.kind === "loading"}>
			{regions}
			{state.kind === "loading" ? <output>{t("admin.loading")}</output> : null}
			{state.kind === "failed" ? (
				<Failure text={t(state.key)} retry={load} retryLabel={t("admin.retry")} />
			) : null}
			{state.kind === "ready" && state.items.length === 0 && !state.incomplete ? (
				<p>{t("inbox.quorum.empty")}</p>
			) : null}
			{state.kind === "ready" && state.items.length > 0 ? (
				<ul data-rolebook-quorum-requests="">
					{state.items.map((item) => (
						<li key={item.requestId}>
							<QuorumCard
								item={item}
								t={t}
								busy={busy}
								offered={quorumActions(item.status).filter(
									(action) => transport[action] !== undefined,
								)}
								onAction={act}
							/>
						</li>
					))}
				</ul>
			) : null}
			{state.kind === "ready" && state.incomplete ? <p>{t("inbox.quorum.incomplete")}</p> : null}
			{state.kind === "ready" && state.moreFailed !== undefined ? (
				<Failure text={t(state.moreFailed)} retryLabel={t("admin.retry")} />
			) : null}
			{state.kind === "ready" && state.nextCursor !== undefined ? (
				<AdminButton
					unavailable={state.loadingMore}
					onActivate={() => loadMore(state.nextCursor as string, state.items)}
				>
					{t("admin.loadMore")}
				</AdminButton>
			) : null}
		</div>
	);
}

const quorumStatus = (t: AdminFormatter, status: GovernancePublicStatus) =>
	t(`inbox.quorum.status.${status}` as AdminMessageKey);

const QUORUM_ACTION_LABEL: Record<QuorumAction, AdminMessageKey> = {
	approve: "inbox.quorum.approve",
	reject: "inbox.quorum.reject",
	cancel: "inbox.quorum.cancel",
	apply: "inbox.quorum.apply",
};

function QuorumCard(props: {
	readonly item: GovernanceRequestSummary;
	readonly t: AdminFormatter;
	readonly busy: boolean;
	readonly offered: readonly QuorumAction[];
	readonly onAction: (action: QuorumAction, item: GovernanceRequestSummary) => void;
}): ReactNode {
	const { item, t } = props;
	const headingId = useId();
	return (
		<article aria-labelledby={headingId} data-rolebook-quorum-request="">
			<h3 id={headingId}>
				{t("inbox.quorum.heading", {
					kind: t(`inbox.quorum.kind.${item.commandKind}` as AdminMessageKey),
					resource: refLabel(item.resource),
				})}
			</h3>
			<dl>
				<dt>{t("inbox.quorum.status")}</dt>
				<dd data-status={item.status}>{quorumStatus(t, item.status)}</dd>
				<dt>{t("inbox.quorum.approvals")}</dt>
				<dd>
					{t("inbox.quorum.approvalCount", {
						count: item.approvalCount,
						threshold: item.threshold,
					})}
				</dd>
				<dt>{t("inbox.quorum.requester")}</dt>
				<dd>{refLabel(item.requester)}</dd>
				<dt>{t("inbox.quorum.created")}</dt>
				<dd>
					<Time ms={item.createdAt} />
				</dd>
				<dt>{t("inbox.quorum.expires")}</dt>
				<dd>
					<Time ms={item.expiresAt} />
				</dd>
			</dl>
			{props.offered.length === 0 ? null : (
				<div>
					{props.offered.map((action) => (
						<AdminButton
							key={action}
							unavailable={props.busy}
							describedBy={headingId}
							onActivate={() => props.onAction(action, item)}
						>
							{t(QUORUM_ACTION_LABEL[action])}
						</AdminButton>
					))}
				</div>
			)}
		</article>
	);
}

type HoldsState =
	| { readonly kind: "loading" }
	| { readonly kind: "failed"; readonly key: AdminMessageKey }
	| { readonly kind: "ready"; readonly items: readonly GuardrailHold[] };

type HoldAction = "approve" | "reject" | "cancel";

const HOLD_ACTION_LABEL: Record<HoldAction, AdminMessageKey> = {
	approve: "inbox.holds.approve",
	reject: "inbox.holds.reject",
	cancel: "inbox.holds.cancel",
};

function HoldsPanel(props: {
	readonly transport: GuardrailHoldTransport;
	readonly t: AdminFormatter;
}): ReactNode {
	const { transport, t } = props;
	const [state, setState] = useState<HoldsState>({ kind: "loading" });
	const [busy, setBusy] = useState(false);
	const next = useGeneration();
	const { announce, regions } = useRegions();
	const container = useRef<HTMLDivElement>(null);
	const mounted = useMounted();
	const keepFocus = useFocusWhenLost(container, state);

	const load = useCallback(() => {
		const live = next();
		setState({ kind: "loading" });
		invoke(() => transport.list()).then(
			(answer) => {
				if (!live()) return;
				const items = list(answer, guardrailHold);
				setState(
					items === undefined
						? { kind: "failed", key: "admin.malformed" }
						: { kind: "ready", items },
				);
			},
			() => {
				if (live()) setState({ kind: "failed", key: "admin.unavailable" });
			},
		);
	}, [transport, next]);

	// An action that outlives its transport reloads through the current one.
	const reload = useRef(load);
	useEffect(() => {
		reload.current = load;
		load();
	}, [load]);

	const act = (action: HoldAction, hold: GuardrailHold, comment: string) => {
		const run = transport[action];
		if (run === undefined || busy) return;
		setBusy(true);
		const settle = (tone: "status" | "alert", text: string) => {
			if (!mounted.current) return;
			setBusy(false);
			announce(tone, text);
			reload.current();
			keepFocus();
		};
		const input =
			action === "cancel" || comment.trim() === ""
				? { requestId: hold.id }
				: { requestId: hold.id, comment };
		invoke(() =>
			(run as (input: { requestId: string; comment?: string }) => unknown).call(transport, input),
		).then(
			(answer) => {
				const updated = guardrailHold(answer);
				if (updated === undefined || updated.id !== hold.id)
					settle("alert", t("inbox.action.failed"));
				else
					settle(
						"status",
						t("inbox.holds.outcome", {
							status: t(`inbox.holds.status.${updated.status}` as AdminMessageKey),
						}),
					);
			},
			() => settle("alert", t("inbox.action.failed")),
		);
	};

	return (
		<div ref={container} tabIndex={-1} aria-busy={state.kind === "loading"}>
			{regions}
			{state.kind === "loading" ? <output>{t("admin.loading")}</output> : null}
			{state.kind === "failed" ? (
				<Failure text={t(state.key)} retry={load} retryLabel={t("admin.retry")} />
			) : null}
			{state.kind === "ready" && state.items.length === 0 ? <p>{t("inbox.holds.empty")}</p> : null}
			{state.kind === "ready" && state.items.length > 0 ? (
				<ul data-rolebook-guardrail-holds="">
					{state.items.map((hold) => (
						<li key={hold.id}>
							<HoldCard
								hold={hold}
								t={t}
								busy={busy}
								offered={
									hold.status === "pending"
										? (["approve", "reject", "cancel"] as const).filter(
												(action) => transport[action] !== undefined,
											)
										: []
								}
								onAction={act}
							/>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

function HoldCard(props: {
	readonly hold: GuardrailHold;
	readonly t: AdminFormatter;
	readonly busy: boolean;
	readonly offered: readonly HoldAction[];
	readonly onAction: (action: HoldAction, hold: GuardrailHold, comment: string) => void;
}): ReactNode {
	const { hold, t } = props;
	const headingId = useId();
	const commentId = useId();
	const [comment, setComment] = useState("");
	const grantNoteId = useId();
	const commentable = props.offered.some((action) => action !== "cancel");
	return (
		<article aria-labelledby={headingId} data-rolebook-guardrail-hold="">
			<h3 id={headingId}>
				{t("inbox.holds.heading", {
					permission: hold.permission,
					resource: refLabel(hold.resource),
				})}
			</h3>
			<dl>
				<dt>{t("inbox.holds.status")}</dt>
				<dd data-status={hold.status}>
					{t(`inbox.holds.status.${hold.status}` as AdminMessageKey)}
				</dd>
				{hold.field === undefined ? null : (
					<>
						<dt>{t("inbox.holds.field")}</dt>
						<dd>{hold.field}</dd>
					</>
				)}
				<dt>{t("inbox.holds.subject")}</dt>
				<dd>{refLabel(hold.subject)}</dd>
				{hold.reason === undefined ? null : (
					<>
						<dt>{t("inbox.holds.reason")}</dt>
						<dd>{hold.reason}</dd>
					</>
				)}
				<dt>{t("inbox.holds.approvers")}</dt>
				<dd>{hold.approvers.map(refLabel).join(", ")}</dd>
				<dt>{t("inbox.holds.created")}</dt>
				<dd>
					<Time ms={Date.parse(hold.createdAt)} />
				</dd>
				<dt>{t("inbox.holds.expires")}</dt>
				<dd>
					<Time ms={Date.parse(hold.expiresAt)} />
				</dd>
				{hold.resolution === undefined ? null : (
					<>
						<dt>{t("inbox.holds.resolvedBy")}</dt>
						<dd>{refLabel(hold.resolution.by)}</dd>
						<dt>{t("inbox.holds.resolvedAt")}</dt>
						<dd>
							<Time ms={Date.parse(hold.resolution.at)} />
						</dd>
						{hold.resolution.comment === undefined ? null : (
							<>
								<dt>{t("inbox.holds.comment")}</dt>
								<dd>{hold.resolution.comment}</dd>
							</>
						)}
					</>
				)}
				{hold.status === "approved" && hold.resolution?.grantExpiresAt !== undefined ? (
					<>
						<dt>{t("inbox.holds.grantExpires")}</dt>
						<dd aria-describedby={grantNoteId}>
							<Time ms={Date.parse(hold.resolution.grantExpiresAt)} />
						</dd>
					</>
				) : null}
			</dl>
			{hold.status === "approved" ? (
				<p id={grantNoteId}>{t("inbox.holds.grantRepeatable")}</p>
			) : null}
			{props.offered.length === 0 ? null : (
				<div>
					{commentable ? (
						<>
							<label htmlFor={commentId}>{t("inbox.holds.commentInput")}</label>
							<input
								id={commentId}
								type="text"
								maxLength={2000}
								value={comment}
								onChange={(event) => setComment(event.currentTarget.value)}
							/>
						</>
					) : null}
					{props.offered.map((action) => (
						<AdminButton
							key={action}
							unavailable={props.busy}
							describedBy={headingId}
							onActivate={() => props.onAction(action, hold, comment)}
						>
							{t(HOLD_ACTION_LABEL[action])}
						</AdminButton>
					))}
				</div>
			)}
		</article>
	);
}
