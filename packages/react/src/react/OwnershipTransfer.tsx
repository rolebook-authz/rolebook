import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { SharingResource, SubjectRef } from "../core/scope.js";
import { ConfirmDialog, focusLost, useAnnouncer, useIsomorphicLayoutEffect } from "./a11y.js";
import { useSharingContext } from "./context.js";
import { DirectoryPicker } from "./DirectoryPicker.js";
import { useSharingAccess, useSharingMutations } from "./hooks.js";
import { IntentPanel } from "./IntentPanel.js";
import type { RoleOption } from "./MembersList.js";
import { ActionButton, useControlMode, useLiveFence, useViewKey } from "./view.js";

export interface OwnershipTransferProps {
	readonly resource: SharingResource;
	/** Roles the current owner may keep after the transfer. Omit for no choice (no role kept). */
	readonly formerOwnerRoles?: readonly RoleOption[];
	/** Subject type for a typed-in ID when the provider has no `searchDirectory`. Default `user`. */
	readonly subjectType?: string;
}

/** What a confirmation was opened for. Confirming sends exactly this, or nothing. */
interface PendingTransfer {
	readonly viewKey: string;
	readonly resource: SharingResource;
	readonly to: SubjectRef;
	readonly formerOwnerRole: string;
}

/**
 * Transfer ownership, after a modal confirmation. Only the current owner can do this; the server
 * refuses anyone else whatever the hint said. A change of actor, tenant, policy, context or
 * resource starts a new, empty view and closes any open confirmation without sending.
 */
export function OwnershipTransfer(props: OwnershipTransferProps): ReactNode {
	return <OwnershipTransferView key={useViewKey(props.resource)} {...props} />;
}

function OwnershipTransferView(props: OwnershipTransferProps): ReactNode {
	const { resource } = props;
	const { t, searchDirectory, describeSubject } = useSharingContext();
	const { state } = useSharingAccess(resource);
	const mutations = useSharingMutations(resource);
	const announcer = useAnnouncer();
	const fence = useLiveFence();
	const viewKey = useViewKey(resource);
	const currentView = useRef(viewKey);
	currentView.current = viewKey;
	const headingId = useId();
	const idInput = useId();
	const roleId = useId();
	const mode = useControlMode(state, "ownership");
	const [picked, setPicked] = useState<SubjectRef | undefined>(undefined);
	const [typedId, setTypedId] = useState("");
	const [chosenFormerRole, setFormerRole] = useState("");
	// The role options can load late or change under an open form. What is sent is always what the
	// select shows: a choice that is no longer offered falls back to keeping no role, and without a
	// select no role is kept.
	const roleOffered = (role: string) =>
		role === "" || props.formerOwnerRoles?.some((option) => option.value === role) === true;
	const formerRole = roleOffered(chosenFormerRole) ? chosenFormerRole : "";
	// ...and the dropped choice is forgotten, so it does not come back if the option returns.
	useEffect(() => {
		if (chosenFormerRole !== formerRole) setFormerRole(formerRole);
	}, [chosenFormerRole, formerRole]);
	const [confirming, setConfirming] = useState<PendingTransfer | undefined>(undefined);
	// An open confirmation must never submit a role the application has since withdrawn.
	const confirmingValid =
		confirming !== undefined && roleOffered(confirming.formerOwnerRole) ? confirming : undefined;
	useEffect(() => {
		if (confirming !== undefined && confirmingValid === undefined) setConfirming(undefined);
	}, [confirming, confirmingValid]);
	const heading = useRef<HTMLHeadingElement>(null);
	const transferred = useRef(false);

	useEffect(() => {
		if (mode !== "hidden") return;
		setPicked(undefined);
		setTypedId("");
		setConfirming(undefined);
	}, [mode]);
	const visible =
		mode !== "hidden" || mutations.outcome !== undefined || mutations.unresolved.length > 0;
	// After a transfer sent from here the actor is usually no longer the owner, and the form (with
	// the button that had focus) goes away. Focus then moves to the heading instead of falling to the
	// document body. It never moves when the user is somewhere else. If `mode` becomes hidden before
	// the outcome renders the heading, wait until the heading mounts instead of dropping the flag.
	useIsomorphicLayoutEffect(() => {
		if (mode !== "hidden" || !transferred.current || !visible) return;
		const target = heading.current;
		if (!target) return;
		transferred.current = false;
		if (focusLost()) target.focus();
	}, [mode, visible]);

	if (!visible) {
		return null;
	}

	const target = (): SubjectRef | undefined => {
		if (searchDirectory !== undefined) return picked;
		const id = typedId.trim();
		return id === "" ? undefined : { type: props.subjectType ?? "user", id };
	};

	const onSubmit = (event: FormEvent) => {
		event.preventDefault();
		if (mode !== "enabled" || mutations.busy) return;
		const to = target();
		if (to === undefined) return announcer.announceKey("alert", "transfer.recipientRequired");
		setConfirming({ viewKey, resource, to, formerOwnerRole: formerRole });
	};

	const transfer = async (pending: PendingTransfer) => {
		// The confirmation belongs to the view, resource and currently offered roles it was opened for.
		if (pending.viewKey !== currentView.current || !roleOffered(pending.formerOwnerRole)) return;
		const current = fence();
		transferred.current = true;
		const outcome = await mutations.submit({
			kind: "transferOwnership",
			resource: pending.resource,
			to: pending.to,
			...(pending.formerOwnerRole === "" ? {} : { formerOwnerRole: pending.formerOwnerRole }),
		});
		if (!current()) return;
		// A transfer that did not apply leaves the form in place: nothing to move focus from.
		if (outcome.status !== "applied") transferred.current = false;
		announcer.announceOutcome(outcome);
	};

	return (
		<section aria-labelledby={headingId} data-rolebook-transfer="">
			<h2 id={headingId} ref={heading} tabIndex={-1}>
				{t("transfer.title")}
			</h2>
			{mode === "hidden" ? null : (
				<form onSubmit={onSubmit} noValidate aria-busy={mode === "disabled" ? "true" : undefined}>
					{mode === "disabled" ? <p>{t("access.stale")}</p> : null}
					{searchDirectory === undefined ? (
						<div>
							<label htmlFor={idInput}>{t("transfer.subjectId")}</label>
							<input
								id={idInput}
								type="text"
								autoComplete="off"
								value={typedId}
								onChange={(event) => setTypedId(event.currentTarget.value)}
							/>
						</div>
					) : (
						<DirectoryPicker
							resource={resource}
							purpose="transfer"
							label={t("transfer.search")}
							selected={picked}
							onSelect={setPicked}
						/>
					)}
					{props.formerOwnerRoles === undefined ? null : (
						<div>
							<label htmlFor={roleId}>{t("transfer.formerRole")}</label>
							<select
								id={roleId}
								value={formerRole}
								onChange={(event) => setFormerRole(event.currentTarget.value)}
							>
								<option value="">{t("transfer.formerRoleNone")}</option>
								{props.formerOwnerRoles.map((option) => (
									<option key={option.value} value={option.value}>
										{option.label}
									</option>
								))}
							</select>
						</div>
					)}
					<ActionButton type="submit" unavailable={mode !== "enabled" || mutations.busy}>
						{t("transfer.submit")}
					</ActionButton>
				</form>
			)}
			{announcer.regions}
			<IntentPanel mutations={mutations} onOutcome={announcer.announceOutcome} />
			{confirmingValid === undefined ? null : (
				<ConfirmDialog
					title={t("transfer.confirmTitle", { member: describeSubject(confirmingValid.to) })}
					confirmLabel={t("transfer.submit")}
					onCancel={() => setConfirming(undefined)}
					onConfirm={() => {
						const pending = confirmingValid;
						setConfirming(undefined);
						void transfer(pending);
					}}
				>
					<p>{t("transfer.confirmBody")}</p>
				</ConfirmDialog>
			)}
		</section>
	);
}
