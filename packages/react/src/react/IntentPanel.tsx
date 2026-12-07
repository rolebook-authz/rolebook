import { type ReactNode, useState } from "react";
import type { SharingMessageKey } from "../core/messages.js";
import type { SharingMutationOutcome, UnresolvedIntent } from "../core/mutations.js";
import { ConfirmDialog } from "./a11y.js";
import { useSharingContext } from "./context.js";
import type { SharingMutations } from "./hooks.js";
import { ActionButton, useLiveFence } from "./view.js";

export interface IntentPanelProps {
	readonly mutations: SharingMutations;
	readonly onOutcome: (outcome: SharingMutationOutcome) => void;
}

/**
 * Unresolved changes for one resource: what was sent and never confirmed. Retry, status check,
 * abandon and release are offered only when the application configured them; none is automatic.
 */
export function IntentPanel({ mutations, onOutcome }: IntentPanelProps): ReactNode {
	const { t } = useSharingContext();
	const [abandoning, setAbandoning] = useState<UnresolvedIntent | undefined>(undefined);
	const fence = useLiveFence();
	if (mutations.unresolvedError !== undefined) {
		return <p role="alert">{t(`unavailable.${mutations.unresolvedError}`)}</p>;
	}
	if (mutations.unresolved.length === 0) return null;
	const kindLabel = (intent: UnresolvedIntent) =>
		t(`intent.kind.${intent.kind}` as SharingMessageKey);
	const act = async (operation: () => Promise<SharingMutationOutcome>) => {
		const current = fence();
		const outcome = await operation();
		if (current()) onOutcome(outcome);
	};

	return (
		<div data-rolebook-intents="">
			<h3>{t("intent.title")}</h3>
			<ul>
				{mutations.unresolved.map((intent) => {
					const kind = kindLabel(intent);
					return (
						<li key={intent.intentId}>
							<span>
								{t("intent.item", {
									kind,
									status: t(`intent.status.${intent.status}` as SharingMessageKey),
									sentAt: new Date(intent.sentAt).toLocaleString(),
								})}
								{intent.storageFault === true ? ` (${t("intent.storageFault")})` : null}
							</span>
							{mutations.capabilities.retry && intent.status !== "abandoned" ? (
								<ActionButton
									unavailable={intent.inFlight}
									onActivate={() => void act(() => mutations.retry(intent.intentId))}
								>
									{t("intent.retry", { kind })}
								</ActionButton>
							) : null}
							{mutations.capabilities.resolve ? (
								<ActionButton
									unavailable={intent.inFlight}
									onActivate={() => void act(() => mutations.reconcile(intent.intentId))}
								>
									{t("intent.reconcile", { kind })}
								</ActionButton>
							) : null}
							{intent.status !== "abandoned" ? (
								<ActionButton
									unavailable={intent.inFlight}
									onActivate={() => setAbandoning(intent)}
								>
									{t("intent.abandon", { kind })}
								</ActionButton>
							) : mutations.capabilities.release ? (
								<button
									type="button"
									onClick={() => void act(() => mutations.release(intent.intentId))}
								>
									{t("intent.release", { kind })}
								</button>
							) : null}
						</li>
					);
				})}
			</ul>
			{abandoning === undefined ? null : (
				<ConfirmDialog
					title={t("intent.abandonTitle")}
					confirmLabel={t("intent.abandon", { kind: kindLabel(abandoning) })}
					onCancel={() => setAbandoning(undefined)}
					onConfirm={() => {
						const intent = abandoning;
						setAbandoning(undefined);
						void act(() => mutations.abandon(intent.intentId));
					}}
				>
					<p>{t("intent.abandonBody")}</p>
				</ConfirmDialog>
			)}
		</div>
	);
}
