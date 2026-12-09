import type { InheritedAccessMember } from "@rolebook/sharing";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type {
	SharingKitDetailedAccessMember,
	SharingKitDetailedPendingInvitation,
} from "../core/client.js";
import type { SharingMutationOutcome } from "../core/mutations.js";
import type { SharingResource } from "../core/scope.js";
import {
	ConfirmDialog,
	focusLost,
	fromLocalInput,
	toLocalInput,
	useAnnouncer,
	useIsomorphicLayoutEffect,
} from "./a11y.js";
import { useSharingContext } from "./context.js";
import { useSharingAccess, useSharingMutations } from "./hooks.js";
import { IntentPanel } from "./IntentPanel.js";
import {
	ActionButton,
	type ControlMode,
	useControlMode,
	useLiveFence,
	useViewKey,
} from "./view.js";

/** A role the user may pick, with its display label. The server still decides what is allowed. */
export interface RoleOption {
	readonly value: string;
	readonly label: string;
}

export interface MembersListProps {
	readonly resource: SharingResource;
	/** Roles offered for a role change. Without them, no role control renders. */
	readonly roles?: readonly RoleOption[];
	/** Shown in the table caption. Default `type:id`. */
	readonly resourceLabel?: string;
	/** Offer an access-end (membership expiry) control per member. Default `true`. */
	readonly allowExpiry?: boolean;
}

/** What a removal confirmation was opened for. Confirming removes exactly this, or nothing. */
interface PendingRevoke {
	readonly viewKey: string;
	readonly resource: SharingResource;
	readonly member: SharingKitDetailedAccessMember;
}

/** A row whose removal was confirmed here: where focus goes when it disappears. */
interface RemovedRow {
	readonly group: "member" | "invitation";
	readonly key: string;
	readonly index: number;
}

const memberKey = (member: SharingKitDetailedAccessMember) =>
	`${member.subject.type}\u0000${member.subject.id}`;

/**
 * The owner, members and (when the server includes them) pending invitations of one resource,
 * with role change, access end, member removal and invitation revocation where the hints allow.
 * While the description is re-read the controls stay in place, disabled, so focus and drafts
 * survive. A change of actor, tenant, policy, context or resource starts a new, empty view.
 */
export function MembersList(props: MembersListProps): ReactNode {
	return <MembersListView key={useViewKey(props.resource)} {...props} />;
}

function MembersListView(props: MembersListProps): ReactNode {
	const { resource } = props;
	const { t, describeSubject } = useSharingContext();
	const { state, reload } = useSharingAccess(resource);
	const mutations = useSharingMutations(resource);
	const announcer = useAnnouncer();
	const fence = useLiveFence();
	const viewKey = useViewKey(resource);
	const currentView = useRef(viewKey);
	currentView.current = viewKey;
	const headingId = useId();
	const section = useRef<HTMLElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const removed = useRef<RemovedRow | undefined>(undefined);
	const [revoking, setRevoking] = useState<PendingRevoke | undefined>(undefined);
	const hints = state.status === "fresh" ? state.hints : undefined;
	const memberMode = useControlMode(state, "members");
	const invitationMode = useControlMode(state, "invitations");
	const manageMembers = memberMode !== "hidden";

	useEffect(() => {
		if (memberMode === "hidden") setRevoking(undefined);
	}, [memberMode]);

	const finish = (outcome: SharingMutationOutcome) => announcer.announceOutcome(outcome);
	const submit = async (command: Parameters<typeof mutations.submit>[0], row?: RemovedRow) => {
		const current = fence();
		if (row !== undefined) removed.current = row;
		const outcome = await mutations.submit(command);
		if (!current()) return;
		// A removal that did not apply leaves its row in place: nothing to move focus from.
		if (row !== undefined && removed.current === row && outcome.status !== "applied") {
			removed.current = undefined;
		}
		finish(outcome);
	};

	// When a row removed from here disappears and takes the focused control with it, focus moves to
	// the same control on the row that took its place, else the one before it, else the heading. It
	// never falls back to the document body, and it never moves when the user is somewhere else.
	const listed =
		state.status === "fresh" || state.status === "stale"
			? JSON.stringify([
					state.access.members.map(memberKey),
					(state.access.invitations ?? []).map((invitation) => invitation.id),
				])
			: undefined;
	useIsomorphicLayoutEffect(() => {
		const row = removed.current;
		if (row === undefined || state.status === "loading") return;
		if (listed !== undefined) {
			const [members, invitations] = JSON.parse(listed) as [string[], string[]];
			if ((row.group === "member" ? members : invitations).includes(row.key)) return;
		}
		removed.current = undefined;
		if (!focusLost()) return;
		const actions = [
			...(section.current?.querySelectorAll<HTMLElement>(`[data-rolebook-remove="${row.group}"]`) ??
				[]),
		];
		const target = actions[row.index] ?? actions[row.index - 1] ?? heading.current;
		target?.focus();
	}, [listed, state.status]);
	const roleLabel = (role: string) =>
		props.roles?.find((option) => option.value === role)?.label ?? role;

	let body: ReactNode;
	if (state.status === "loading") body = <p>{t("access.loading")}</p>;
	else if (state.status === "denied") body = <p>{t("access.denied")}</p>;
	else if (state.status === "unavailable") {
		body = (
			<>
				<p>{t("access.unavailable")}</p>
				<button type="button" onClick={reload}>
					{t("access.retry")}
				</button>
			</>
		);
	} else {
		const { access, inherited = [] } = state;
		const ownerName = describeSubject(access.owner.subject);
		body = (
			<>
				{state.status === "stale" ? <p>{t("access.stale")}</p> : null}
				{manageMembers && hints?.members === "no_hint" ? <p>{t("members.noHint")}</p> : null}
				<table>
					<caption>
						{t("members.caption", {
							resource: props.resourceLabel ?? `${resource.type}:${resource.id}`,
						})}
					</caption>
					<thead>
						<tr>
							<th scope="col">{t("members.column.member")}</th>
							<th scope="col">{t("members.column.role")}</th>
							<th scope="col">{t("members.column.expires")}</th>
							{manageMembers ? <th scope="col">{t("members.column.actions")}</th> : null}
						</tr>
					</thead>
					<tbody>
						<tr>
							<th scope="row">{ownerName}</th>
							<td>{t("members.owner")}</td>
							<td>{t("members.never")}</td>
							{manageMembers ? <td /> : null}
						</tr>
						{access.members.map((member) => (
							<MemberRow
								key={memberKey(member)}
								member={member}
								name={describeSubject(member.subject)}
								roleLabel={roleLabel(member.role)}
								roles={props.roles}
								allowExpiry={props.allowExpiry !== false}
								mode={memberMode}
								busy={mutations.busy}
								onSave={(role, expiresAt) =>
									void submit({
										kind: "changeRole",
										resource,
										subject: member.subject,
										role,
										...(expiresAt === undefined ? {} : { expiresAt }),
									})
								}
								onRevoke={() => setRevoking({ viewKey, resource, member })}
								onInvalidExpiry={() =>
									announcer.announce(
										"alert",
										t("members.expiryInvalid", { member: describeSubject(member.subject) }),
									)
								}
							/>
						))}
					</tbody>
				</table>
				{access.members.length === 0 ? <p>{t("members.empty")}</p> : null}
				{access.invitations !== undefined && access.invitations.length > 0 ? (
					<Invitations
						invitations={access.invitations}
						roleLabel={roleLabel}
						mode={invitationMode}
						busy={mutations.busy}
						onRevoke={(invitation, index) =>
							void submit(
								{ kind: "revokeInvitation", resource, invitationId: invitation.id },
								{ group: "invitation", key: invitation.id, index },
							)
						}
					/>
				) : null}
				{inherited.length > 0 ? <InheritedAccess inherited={inherited} /> : null}
			</>
		);
	}

	return (
		<section aria-labelledby={headingId} data-rolebook-members="" ref={section}>
			<h2 id={headingId} ref={heading} tabIndex={-1}>
				{t("members.title")}
			</h2>
			{announcer.regions}
			{body}
			<IntentPanel mutations={mutations} onOutcome={finish} />
			{revoking === undefined ? null : (
				<ConfirmDialog
					title={t("members.revokeTitle", { member: describeSubject(revoking.member.subject) })}
					confirmLabel={t("members.revoke", {
						member: describeSubject(revoking.member.subject),
					})}
					onCancel={() => setRevoking(undefined)}
					onConfirm={() => {
						const pending = revoking;
						setRevoking(undefined);
						// Only the view and resource the dialog was opened for.
						if (pending.viewKey !== currentView.current) return;
						const key = memberKey(pending.member);
						const index =
							state.status === "fresh" || state.status === "stale"
								? state.access.members.findIndex((member) => memberKey(member) === key)
								: -1;
						void submit(
							{
								kind: "revokeMember",
								resource: pending.resource,
								subject: pending.member.subject,
							},
							{ group: "member", key, index: Math.max(0, index) },
						);
					}}
				>
					<p>{t("members.revokeBody", { member: describeSubject(revoking.member.subject) })}</p>
				</ConfirmDialog>
			)}
		</section>
	);
}

function MemberRow(props: {
	readonly member: SharingKitDetailedAccessMember;
	readonly name: string;
	readonly roleLabel: string;
	readonly roles: readonly RoleOption[] | undefined;
	readonly allowExpiry: boolean;
	readonly mode: ControlMode;
	readonly busy: boolean;
	readonly onSave: (role: string, expiresAt: Date | null | undefined) => void;
	readonly onRevoke: () => void;
	readonly onInvalidExpiry: () => void;
}): ReactNode {
	const { t } = useSharingContext();
	const { member, name } = props;
	const original = member.expiresAt === undefined ? "" : toLocalInput(member.expiresAt.getTime());
	const expiryInput = useRef<HTMLInputElement>(null);
	const [draftRole, setRole] = useState(member.role);
	const [expiry, setExpiry] = useState(original);
	const [clearExpiry, setClearExpiry] = useState(false);
	// A new description from the server (after a save here, or anyone else's change) replaces the
	// drafts, so the controls never keep showing a value the server no longer holds.
	useEffect(() => {
		setRole(member.role);
		setExpiry(original);
		setClearExpiry(false);
	}, [member.role, original]);
	const roleId = useId();
	const expiryId = useId();
	const clearId = useId();
	const manage = props.mode !== "hidden";
	const actionsOff = props.mode !== "enabled" || props.busy;
	const canChangeRole = manage && props.roles !== undefined && props.roles.length > 0;
	const canChangeExpiry = manage && props.allowExpiry;
	// The role options can load late or change under an open row. What is saved is always a value
	// the select shows: a draft that is no longer offered falls back to the member's current role.
	const role =
		canChangeRole &&
		(draftRole === member.role || (props.roles ?? []).some((option) => option.value === draftRole))
			? draftRole
			: member.role;
	// ...and the dropped draft is forgotten, so it does not come back if the option returns.
	useEffect(() => {
		if (draftRole !== role) setRole(role);
	}, [draftRole, role]);
	// Only a date that parses is a new end. An emptied or half-typed field is not a change: the
	// server would keep the stored end while the screen showed none. Removing the end is the
	// checkbox's job.
	const draftExpiry = expiry === original ? undefined : fromLocalInput(expiry);
	const changed = role !== member.role || clearExpiry || draftExpiry !== undefined;

	const save = () => {
		// A new end that is typed but does not parse, or that the browser holds half typed (it
		// reports that as an empty value), is refused, never dropped while the role change is saved.
		if (
			canChangeExpiry &&
			!clearExpiry &&
			(expiryInput.current?.validity?.badInput === true ||
				(expiry !== original && expiry.trim() !== "" && draftExpiry === undefined))
		) {
			props.onInvalidExpiry();
			return;
		}
		let expiresAt: Date | null | undefined;
		if (clearExpiry) expiresAt = null;
		else expiresAt = draftExpiry;
		// A draft that is not being saved goes back to what the server holds.
		if (expiresAt === undefined) setExpiry(original);
		props.onSave(role, expiresAt);
	};

	return (
		<tr>
			<th scope="row">{name}</th>
			<td>
				{canChangeRole ? (
					<>
						<label htmlFor={roleId} className="rolebook-visually-hidden">
							{t("members.roleFor", { member: name })}
						</label>
						<select
							id={roleId}
							value={role}
							onChange={(event) => setRole(event.currentTarget.value)}
						>
							{(props.roles ?? []).some((option) => option.value === member.role) ? null : (
								<option value={member.role}>{props.roleLabel}</option>
							)}
							{(props.roles ?? []).map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</>
				) : (
					props.roleLabel
				)}
				{member.roleUnavailable === true ? <span> {t("members.roleUnavailable")}</span> : null}
			</td>
			<td>
				{canChangeExpiry ? (
					<>
						<label htmlFor={expiryId} className="rolebook-visually-hidden">
							{t("members.expiryFor", { member: name })}
						</label>
						<input
							id={expiryId}
							ref={expiryInput}
							type="datetime-local"
							value={expiry}
							disabled={clearExpiry}
							onChange={(event) => setExpiry(event.currentTarget.value)}
						/>
						{member.expiresAt === undefined ? null : (
							<>
								<input
									id={clearId}
									type="checkbox"
									checked={clearExpiry}
									onChange={(event) => setClearExpiry(event.currentTarget.checked)}
								/>
								<label htmlFor={clearId}>{t("members.clearExpiryFor", { member: name })}</label>
							</>
						)}
					</>
				) : member.expiresAt === undefined ? (
					t("members.never")
				) : (
					<time dateTime={member.expiresAt.toISOString()}>{member.expiresAt.toLocaleString()}</time>
				)}
			</td>
			{manage ? (
				<td>
					{canChangeRole || canChangeExpiry ? (
						<ActionButton unavailable={!changed || actionsOff} onActivate={save}>
							{t("members.save", { member: name })}
						</ActionButton>
					) : null}
					<ActionButton
						unavailable={actionsOff}
						onActivate={props.onRevoke}
						data-rolebook-remove="member"
					>
						{t("members.revoke", { member: name })}
					</ActionButton>
				</td>
			) : null}
		</tr>
	);
}

function Invitations(props: {
	readonly invitations: readonly SharingKitDetailedPendingInvitation[];
	readonly roleLabel: (role: string) => string;
	readonly mode: ControlMode;
	readonly busy: boolean;
	readonly onRevoke: (invitation: SharingKitDetailedPendingInvitation, index: number) => void;
}): ReactNode {
	const { t, describeSubject } = useSharingContext();
	const headingId = useId();
	return (
		<section aria-labelledby={headingId}>
			<h3 id={headingId}>{t("members.invitations")}</h3>
			<ul>
				{props.invitations.map((invitation, index) => {
					const recipient =
						invitation.recipient.type === "email"
							? invitation.recipient.email
							: describeSubject(invitation.recipient.subject);
					return (
						<li key={invitation.id}>
							{t("members.invitationTo", {
								recipient,
								role: props.roleLabel(invitation.role),
								expires: invitation.expiresAt.toLocaleString(),
							})}
							{invitation.roleUnavailable === true ? (
								<span> {t("members.roleUnavailable")}</span>
							) : null}
							{props.mode !== "hidden" ? (
								<ActionButton
									unavailable={props.mode !== "enabled" || props.busy}
									onActivate={() => props.onRevoke(invitation, index)}
									data-rolebook-remove="invitation"
								>
									{t("members.revokeInvitation", { recipient })}
								</ActionButton>
							) : null}
						</li>
					);
				})}
			</ul>
		</section>
	);
}

const inheritedKey = (row: InheritedAccessMember) =>
	`${row.from.type}\u0000${row.from.id}\u0000${row.subject.type}\u0000${row.subject.id}`;

/**
 * Access inherited from ancestor resources, read-only here: the ancestor role's rules decide
 * what it allows on this resource, and only a change on the ancestor can change it. Rows are
 * keyed by source and subject, so one person's grants from different ancestors stay distinct.
 */
function InheritedAccess(props: {
	readonly inherited: readonly InheritedAccessMember[];
}): ReactNode {
	const { t, describeSubject } = useSharingContext();
	const headingId = useId();
	return (
		<section aria-labelledby={headingId}>
			<h3 id={headingId}>{t("members.inherited")}</h3>
			<p>{t("members.inheritedNote")}</p>
			<table aria-labelledby={headingId}>
				<thead>
					<tr>
						<th scope="col">{t("members.column.member")}</th>
						<th scope="col">{t("members.column.role")}</th>
						<th scope="col">{t("members.column.source")}</th>
						<th scope="col">{t("members.column.depth")}</th>
						<th scope="col">{t("members.column.expires")}</th>
					</tr>
				</thead>
				<tbody>
					{props.inherited.map((row) => (
						<tr key={inheritedKey(row)}>
							<th scope="row">{describeSubject(row.subject)}</th>
							<td>
								{row.role}
								{row.roleUnavailable === true ? <span> {t("members.roleUnavailable")}</span> : null}
							</td>
							<td>{`${row.from.type}:${row.from.id}`}</td>
							<td>{row.depth}</td>
							<td>
								{row.expiresAt === undefined ? (
									t("members.never")
								) : (
									<time dateTime={row.expiresAt.toISOString()}>
										{row.expiresAt.toLocaleString()}
									</time>
								)}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</section>
	);
}
