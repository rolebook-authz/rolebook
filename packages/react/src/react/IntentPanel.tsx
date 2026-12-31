import { type ReactNode, useEffect, useInsertionEffect, useRef, useState } from "react";
import type { SharingMessageKey } from "../core/messages.js";
import type { SharingMutationOutcome, UnresolvedIntent } from "../core/mutations.js";
import { ConfirmDialog, useIsomorphicLayoutEffect } from "./a11y.js";
import { useSharingContext } from "./context.js";
import { mutationViewOf, type SharingMutations } from "./hooks.js";
import { ActionButton, useLiveFence } from "./view.js";

export interface IntentPanelProps {
	readonly mutations: SharingMutations;
	readonly onOutcome: (outcome: SharingMutationOutcome) => void;
}

/** An outcome that arrived while the panel was hidden, and the view it belongs to. */
interface PendingOutcome {
	readonly view: unknown;
	readonly outcome: SharingMutationOutcome;
}

/**
 * Unresolved changes for one resource: what was sent and never confirmed. Retry, status check,
 * abandon and release are offered only when the application configured them; none is automatic.
 *
 * An application may render it without a key, so it follows the view of `mutations` itself: once that
 * shows another scope, resource or runner, an open confirmation closes and `onOutcome` is not called for
 * what was started before. While a `<Suspense>` fallback or an `<Activity>` hides it, an outcome waits
 * and reaches `onOutcome` once the same view is shown again.
 */
export function IntentPanel({ mutations, onOutcome }: IntentPanelProps): ReactNode {
	const { t, scope } = useSharingContext();
	// A copy of `mutations` does not say which view it belongs to. The scope is what is left to go by.
	const view = mutationViewOf(mutations) ?? scope;
	const [abandoningState, setAbandoningState] = useState<
		{ readonly view: unknown; readonly intent: UnresolvedIntent } | undefined
	>(undefined);
	// Another view's confirmation is ignored from the first render after the change.
	const abandoning = abandoningState?.view === view ? abandoningState?.intent : undefined;
	useEffect(() => {
		if (abandoningState !== undefined && abandoningState.view !== view)
			setAbandoningState(undefined);
	}, [abandoningState, view]);
	const fence = useLiveFence(view);
	const onOutcomeRef = useRef(onOutcome);
	useInsertionEffect(() => {
		onOutcomeRef.current = onOutcome;
	}, [onOutcome]);
	const visible = useRef(false);
	useIsomorphicLayoutEffect(() => {
		visible.current = true;
		return () => {
			visible.current = false;
		};
	}, []);
	// Outcomes that arrive while hidden wait in state, for a layout effect that runs only once the panel is
	// shown. React 18 ends the fence of a panel it unmounts while hidden only in a passive effect, some
	// time after the commit: an outcome that arrives in between goes with the state instead.
	const [pendingOutcomes, setPendingOutcomes] = useState<readonly PendingOutcome[]>([]);
	/** What was handed over already, by identity: React may commit a later outcome before an earlier one. */
	const deliveredOutcomes = useRef<WeakSet<PendingOutcome> | undefined>(undefined);
	useIsomorphicLayoutEffect(() => {
		if (pendingOutcomes.length === 0) return;
		// Only what is handed over below: another outcome may be queued that this render does not show yet.
		const seen = new Set(pendingOutcomes);
		setPendingOutcomes((pending) => {
			const remaining = pending.filter((item) => item.view === view && !seen.has(item));
			return remaining.length === pending.length ? pending : remaining;
		});
		deliveredOutcomes.current ??= new WeakSet();
		for (const item of pendingOutcomes) {
			// Strict Mode runs this again with the same state.
			if (item.view !== view || deliveredOutcomes.current.has(item)) continue;
			deliveredOutcomes.current.add(item);
			// As in `act`, a throw becomes an unhandled rejection. It must not take down the tree.
			void (async () => onOutcomeRef.current(item.outcome))();
		}
	}, [pendingOutcomes, view]);
	if (mutations.unresolvedError !== undefined) {
		return <p role="alert">{t(`unavailable.${mutations.unresolvedError}`)}</p>;
	}
	if (mutations.unresolved.length === 0) return null;
	const kindLabel = (intent: UnresolvedIntent) =>
		t(`intent.kind.${intent.kind}` as SharingMessageKey);
	const act = async (operation: () => Promise<SharingMutationOutcome>) => {
		const current = fence();
		const outcome = await operation();
		if (!current()) return;
		if (visible.current) {
			onOutcomeRef.current(outcome);
			return;
		}
		// Made here, because Strict Mode runs the updater twice.
		const arrived: PendingOutcome = { view, outcome };
		setPendingOutcomes((pending) => [...pending.filter((item) => item.view === view), arrived]);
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
									onActivate={() => setAbandoningState({ view, intent })}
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
					onCancel={() => setAbandoningState(undefined)}
					onConfirm={() => {
						const intent = abandoning;
						setAbandoningState(undefined);
						void act(() => mutations.abandon(intent.intentId));
					}}
				>
					<p>{t("intent.abandonBody")}</p>
				</ConfirmDialog>
			)}
		</div>
	);
}
