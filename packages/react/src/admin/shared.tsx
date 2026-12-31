import {
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { type AdminFormatter, type AdminMessages, adminFormatter } from "./messages.js";
import type { AdminRef } from "./types.js";

/** The formatter for a component's `messages` override, stable while the override is. */
export function useAdminText(messages: Partial<AdminMessages> | undefined): AdminFormatter {
	return useMemo(() => adminFormatter(messages), [messages]);
}

/** `type:id`, the display form of a reference. */
export const refLabel = (ref: AdminRef): string => `${ref.type}:${ref.id}`;

/** A `<time>` for Unix milliseconds, in the viewer's locale. */
export function Time(props: { readonly ms: number }): ReactNode {
	const date = new Date(props.ms);
	return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

/**
 * A guard for answers that arrive after the view moved on: `next()` starts a new generation and
 * returns a check that is true only while it is still the latest and the component is mounted.
 */
export function useGeneration(): () => () => boolean {
	const generation = useRef(0);
	useEffect(
		() => () => {
			generation.current += 1;
		},
		[],
	);
	return useCallback(() => {
		generation.current += 1;
		const mine = generation.current;
		return () => generation.current === mine;
	}, []);
}

interface Announcement {
	readonly tone: "status" | "alert";
	readonly text: string;
	readonly id: number;
}

/**
 * A polite status region and an assertive, focusable alert region. An alert takes focus so
 * keyboard and screen-reader users land on it. A repeated identical message is announced again.
 * `clear` empties both regions.
 */
export function useRegions(): {
	readonly announce: (tone: "status" | "alert", text: string) => void;
	readonly clear: () => void;
	readonly regions: ReactNode;
} {
	const [current, setCurrent] = useState<Announcement | undefined>(undefined);
	const counter = useRef(0);
	const alert = useRef<HTMLDivElement>(null);
	const announce = useCallback((tone: "status" | "alert", text: string) => {
		counter.current += 1;
		setCurrent({ tone, text, id: counter.current });
	}, []);
	const clear = useCallback(() => setCurrent(undefined), []);
	useEffect(() => {
		if (current?.tone === "alert") alert.current?.focus();
	}, [current]);
	const regions = (
		<>
			<output aria-live="polite" aria-atomic="true" data-rolebook-status="">
				{current?.tone === "status" ? <span key={current.id}>{current.text}</span> : null}
			</output>
			<div role="alert" aria-atomic="true" tabIndex={-1} ref={alert} data-rolebook-alert="">
				{current?.tone === "alert" ? <span key={current.id}>{current.text}</span> : null}
			</div>
		</>
	);
	return { announce, clear, regions };
}

/** An explicit failure with a retry: rendered instead of data that could not be read. */
export function Failure(props: {
	readonly text: string;
	readonly retry?: () => void;
	readonly retryLabel: string;
}): ReactNode {
	return (
		<div role="alert" data-rolebook-admin-failure="">
			<p>{props.text}</p>
			{props.retry === undefined ? null : (
				<button type="button" onClick={props.retry}>
					{props.retryLabel}
				</button>
			)}
		</div>
	);
}

/** Whether keyboard focus fell to the document body, or went with a removed element. */
export function focusLost(): boolean {
	const active = document.activeElement;
	return active === null || active === document.body || !active.isConnected;
}

/**
 * Returns a function that asks for focus to move to `target` once the next `state` is rendered, if
 * focus was lost by then. React renders updates later, so a check right after them is too early.
 */
export function useFocusWhenLost(
	target: RefObject<HTMLElement | null>,
	state: unknown,
): () => void {
	const asked = useRef(false);
	useEffect(() => {
		if (!asked.current) return;
		asked.current = false;
		if (focusLost()) target.current?.focus();
	}, [state, target]);
	return useCallback(() => {
		asked.current = true;
	}, []);
}

/**
 * A button that refuses activation with `aria-disabled` rather than `disabled`, so a focused
 * button keeps focus while it is temporarily refused.
 */
export function AdminButton(props: {
	readonly unavailable: boolean;
	readonly onActivate: () => void;
	readonly children: ReactNode;
	readonly describedBy?: string | undefined;
}): ReactNode {
	return (
		<button
			type="button"
			aria-disabled={props.unavailable ? "true" : undefined}
			aria-describedby={props.describedBy}
			onClick={(event) => {
				if (props.unavailable) {
					event.preventDefault();
					return;
				}
				props.onActivate();
			}}
		>
			{props.children}
		</button>
	);
}

/**
 * `useLayoutEffect`, or on a server, where neither runs, `useEffect`: React 18 warns about a layout
 * effect in a server render.
 */
export const useIsomorphicLayoutEffect =
	typeof document === "undefined" ? useEffect : useLayoutEffect;

/** True while the component is mounted. */
export function useMounted(): { readonly current: boolean } {
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	return mounted;
}

/**
 * Call a transport function on a later microtask, so a synchronous throw becomes a rejection and
 * a non-promise return value a resolution: either way the caller's failure path runs.
 */
export function invoke(call: () => unknown): Promise<unknown> {
	return Promise.resolve().then(call);
}
