import {
	type ButtonHTMLAttributes,
	type MouseEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
} from "react";
import type { SharingAccessState, SharingActionHints } from "../core/access.js";
import { normalizeResource, type SharingResource, scopeKey } from "../core/scope.js";
import { useSharingContext } from "./context.js";

/**
 * How a management control is rendered:
 * - `enabled`: a fresh answer offers it.
 * - `disabled`: it was offered by the last fresh answer and that answer is being re-read. The
 *   control stays mounted, keeps focus and drafts, and refuses activation (`aria-disabled`).
 * - `hidden`: nothing offers it (not allowed, denied, unavailable, never read). Drafts are cleared.
 */
export type ControlMode = "enabled" | "disabled" | "hidden";

export function useControlMode(
	state: SharingAccessState,
	capability: keyof SharingActionHints,
): ControlMode {
	const { offerWithoutHint } = useSharingContext();
	const offers = (hint: SharingActionHints[keyof SharingActionHints]) =>
		hint === "allowed" || (hint === "no_hint" && offerWithoutHint);
	if (state.status === "fresh") return offers(state.hints[capability]) ? "enabled" : "hidden";
	if (state.status === "stale") return offers(state.lastHints[capability]) ? "disabled" : "hidden";
	return "hidden";
}

/**
 * The complete identity of one component's view: actor, tenant, policy, context and resource.
 * Components key their stateful body by it, so a change of any part discards drafts, selections,
 * open dialogs, announcements and one-time invitation handoffs.
 */
export function useViewKey(resource: SharingResource): string {
	const { scope } = useSharingContext();
	return useMemo(
		() => scopeKey(scope, normalizeResource(resource)),
		[scope, resource.type, resource.id],
	);
}

/**
 * A fence for continuations that outlive a click: `capture()` returns a check that is true only
 * while this component instance is still mounted. A view change remounts the body (it is keyed by
 * the view identity), so a late outcome can never be announced, or a one-time link offered, in
 * another actor's, tenant's or resource's view.
 */
export function useLiveFence(): () => () => boolean {
	const generation = useRef(0);
	useEffect(() => {
		generation.current += 1;
		const mounted = generation.current;
		return () => {
			if (generation.current === mounted) generation.current += 1;
		};
	}, []);
	return useCallback(() => {
		const captured = generation.current;
		return () => generation.current === captured;
	}, []);
}

/**
 * A button that refuses activation with `aria-disabled` instead of the `disabled` attribute, so a
 * focused button keeps focus while it is temporarily unavailable.
 */
export function ActionButton(
	props: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "disabled" | "onClick"> & {
		readonly unavailable: boolean;
		readonly onActivate?: () => void;
		readonly children?: ReactNode;
	},
): ReactNode {
	const { unavailable, onActivate, children, type, ...rest } = props;
	return (
		<button
			{...rest}
			type={type === "submit" ? "submit" : "button"}
			aria-disabled={unavailable ? "true" : undefined}
			onClick={(event: MouseEvent<HTMLButtonElement>) => {
				if (unavailable) {
					event.preventDefault();
					return;
				}
				onActivate?.();
			}}
		>
			{children}
		</button>
	);
}
