import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { InvitationOutcome } from "../core/mutations.js";
import type { SharingResource, SubjectRef } from "../core/scope.js";
import { fromLocalInput, toLocalInput, useAnnouncer } from "./a11y.js";
import { useSharingContext } from "./context.js";
import { DirectoryPicker } from "./DirectoryPicker.js";
import { useSharingAccess, useSharingMutations } from "./hooks.js";
import { IntentPanel } from "./IntentPanel.js";
import type { RoleOption } from "./MembersList.js";
import { ActionButton, useControlMode, useLiveFence, useViewKey } from "./view.js";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface InviteMemberProps {
	readonly resource: SharingResource;
	readonly roles: readonly RoleOption[];
	/** Offer an email recipient. Default `true`. Some identity adapters accept subjects only. */
	readonly allowEmail?: boolean;
	/** Default invitation lifetime from now, in ms. Default one week. */
	readonly defaultExpiresInMs?: number;
}

/**
 * The default invitation expiry: `now + lifetime`, rounded UP to the next whole hour (unchanged
 * when it is already one), so it is never earlier than the requested lifetime, even for a lifetime
 * shorter than an hour. The exact expiry is part of an invitation's intent, so a default that
 * changed every minute would make the same invitation, submitted again after a reload while the
 * first is unconfirmed, a new intent and a second invitation. Rounding keeps the default identical
 * while `now + lifetime` stays within one hour; beyond it, submit the exact expiry shown, or give
 * the provider a `retryCommands` store.
 */
export function defaultInvitationExpiry(now: number, lifetimeMs: number): number {
	return Math.ceil((now + lifetimeMs) / HOUR_MS) * HOUR_MS;
}

/**
 * Issue a resource invitation. The token goes only to the provider's `onInvitationIssued`; this
 * component never sees or renders it. If the application returns `copyLink`, a one-time
 * "Copy invitation link" button appears and disappears after use. Everything here belongs to one
 * view (actor, tenant, policy, context, resource): a change of any part starts a new, empty view.
 */
export function InviteMember(props: InviteMemberProps): ReactNode {
	return <InviteMemberView key={useViewKey(props.resource)} {...props} />;
}

function InviteMemberView(props: InviteMemberProps): ReactNode {
	const { resource } = props;
	const { t, now, searchDirectory } = useSharingContext();
	const { state } = useSharingAccess(resource);
	const mutations = useSharingMutations(resource);
	const announcer = useAnnouncer();
	const fence = useLiveFence();
	const headingId = useId();
	const emailId = useId();
	const roleId = useId();
	const expiresId = useId();
	const membershipId = useId();
	const membershipInput = useRef<HTMLInputElement>(null);
	const mode = useControlMode(state, "invitations");
	const [initialExpiry] = useState(() =>
		toLocalInput(defaultInvitationExpiry(now(), props.defaultExpiresInMs ?? WEEK_MS)),
	);
	const [subject, setSubject] = useState<SubjectRef | undefined>(undefined);
	const [email, setEmail] = useState("");
	const [chosenRole, setRole] = useState(props.roles[0]?.value ?? "");
	// The role options can load late or change under an open form. What is submitted is always an
	// option the select shows: a choice that is no longer offered falls back to the first one.
	const role = props.roles.some((option) => option.value === chosenRole)
		? chosenRole
		: (props.roles[0]?.value ?? "");
	const [expires, setExpires] = useState(initialExpiry);
	const [membershipExpires, setMembershipExpires] = useState("");
	const [copy, setCopy] = useState<
		Extract<InvitationOutcome, { delivery: "copy_available" }> | undefined
	>(undefined);

	// When nothing offers the form any more, forget who was going to be invited: a recipient must
	// never survive out of sight and be submitted when the form comes back.
	useEffect(() => {
		if (mode !== "hidden") return;
		setSubject(undefined);
		setEmail("");
	}, [mode]);
	// The same when only the person picker goes away: its selection has nothing left to show it.
	useEffect(() => {
		if (searchDirectory === undefined) setSubject(undefined);
	}, [searchDirectory]);

	if (mode === "hidden" && mutations.outcome === undefined && mutations.unresolved.length === 0) {
		return null;
	}

	const onSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (mode !== "enabled" || mutations.busy) return;
		const allowEmail = props.allowEmail !== false;
		const typed = allowEmail ? email.trim() : "";
		if (subject !== undefined && typed !== "") {
			return announcer.announceKey("alert", "invite.recipientConflict");
		}
		const recipient =
			subject !== undefined
				? ({ type: "subject", subject } as const)
				: typed !== ""
					? ({ type: "email", email: typed } as const)
					: undefined;
		if (recipient === undefined) return announcer.announceKey("alert", "invite.recipientRequired");
		const expiresAt = fromLocalInput(expires);
		if (expiresAt === undefined) return announcer.announceKey("alert", "invite.expiryRequired");
		const membershipExpiresAt = fromLocalInput(membershipExpires);
		// Optional means empty. A value that does not parse, or a date the browser holds half
		// typed (it reports that as an empty value), must not become access that never ends.
		if (
			membershipExpiresAt === undefined &&
			(membershipExpires.trim() !== "" || membershipInput.current?.validity?.badInput === true)
		)
			return announcer.announceKey("alert", "invite.membershipExpiryInvalid");
		// Only a new invitation replaces the link still waiting to be copied.
		setCopy(undefined);
		const current = fence();
		const outcome = await mutations.submit({
			kind: "issueInvitation",
			resource,
			recipient,
			role,
			expiresAt,
			...(membershipExpiresAt === undefined ? {} : { membershipExpiresAt }),
		});
		// A view that changed meanwhile never sees this outcome, nor gets its one-time link.
		if (!current()) return;
		announcer.announceOutcome(outcome);
		if (outcome.status === "applied" && outcome.invitation?.delivery === "copy_available") {
			setCopy(outcome.invitation);
		}
		if (outcome.status === "applied") {
			setSubject(undefined);
			setEmail("");
		}
	};

	const onCopy = async () => {
		const handoff = copy;
		setCopy(undefined);
		if (handoff === undefined) return;
		const current = fence();
		const copied = await handoff.copyLink();
		if (!current()) return;
		announcer.announceKey(
			copied ? "status" : "alert",
			copied ? "invite.copied" : "invite.copyFailed",
		);
	};

	return (
		<section aria-labelledby={headingId} data-rolebook-invite="">
			<h2 id={headingId}>{t("invite.title")}</h2>
			{mode === "hidden" ? null : (
				<form
					onSubmit={(event) => void onSubmit(event)}
					noValidate
					aria-busy={mode === "disabled" ? "true" : undefined}
				>
					{mode === "disabled" ? <p>{t("access.stale")}</p> : null}
					{searchDirectory === undefined ? null : (
						<DirectoryPicker
							resource={resource}
							purpose="invite"
							label={t("invite.search")}
							selected={subject}
							onSelect={(picked) => {
								setSubject(picked);
								// One recipient at a time: choosing a person clears a typed address.
								if (picked !== undefined) setEmail("");
							}}
						/>
					)}
					{props.allowEmail === false ? null : (
						<div>
							<label htmlFor={emailId}>{t("invite.email")}</label>
							<input
								id={emailId}
								type="email"
								autoComplete="off"
								value={email}
								onChange={(event) => {
									const value = event.currentTarget.value;
									setEmail(value);
									// Typing an address replaces a chosen person.
									if (value.trim() !== "") setSubject(undefined);
								}}
							/>
						</div>
					)}
					<div>
						<label htmlFor={roleId}>{t("invite.role")}</label>
						<select
							id={roleId}
							value={role}
							onChange={(event) => setRole(event.currentTarget.value)}
						>
							{props.roles.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</div>
					<div>
						<label htmlFor={expiresId}>{t("invite.expires")}</label>
						<input
							id={expiresId}
							type="datetime-local"
							required
							value={expires}
							onChange={(event) => setExpires(event.currentTarget.value)}
						/>
					</div>
					<div>
						<label htmlFor={membershipId}>{t("invite.membershipExpires")}</label>
						<input
							id={membershipId}
							ref={membershipInput}
							type="datetime-local"
							value={membershipExpires}
							onChange={(event) => setMembershipExpires(event.currentTarget.value)}
						/>
					</div>
					<ActionButton type="submit" unavailable={mode !== "enabled" || mutations.busy}>
						{t("invite.submit")}
					</ActionButton>
				</form>
			)}
			{announcer.regions}
			{copy === undefined ? null : (
				<button type="button" onClick={() => void onCopy()}>
					{t("invite.copyLink")}
				</button>
			)}
			<IntentPanel mutations={mutations} onOutcome={announcer.announceOutcome} />
		</section>
	);
}
