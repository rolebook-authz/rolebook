import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { describeOutcome } from "../core/describe.js";
import type { SharingMessageKey } from "../core/messages.js";
import type { SharingMutationOutcome } from "../core/mutations.js";
import { useSharingContext } from "./context.js";

const FOCUSABLE =
	'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Layout effect in the browser (focus before paint); plain effect on the server, where neither runs.
export const useIsomorphicLayoutEffect =
	typeof document === "undefined" ? useEffect : useLayoutEffect;

/**
 * Whether keyboard focus has nowhere to be: the focused control was removed (focus fell back to
 * the document body) or nothing is focused. A component that removed the control the user was on
 * moves focus to a surviving element only then, never away from where the user went.
 */
export function focusLost(): boolean {
	const active = document.activeElement;
	return active === null || active === document.body || !active.isConnected;
}

export interface ConfirmDialogProps {
	readonly title: string;
	readonly children?: ReactNode;
	readonly confirmLabel: string;
	readonly onConfirm: () => void;
	readonly onCancel: () => void;
}

/**
 * A modal confirmation. Where the browser has `HTMLDialogElement.showModal()`, it is opened as a
 * native modal, so the rest of the page is inert (not clickable, not focusable, hidden from
 * assistive technology). Focus moves to Cancel when it opens (the safe choice), Tab and Shift+Tab
 * stay inside it, Escape cancels once, and focus returns to the control that opened it.
 */
export function ConfirmDialog(props: ConfirmDialogProps): ReactNode {
	const { t } = useSharingContext();
	const titleId = useId();
	const bodyId = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	const cancel = useRef<HTMLButtonElement>(null);
	const settled = useRef(false);
	// Each choice is taken once, whichever of Escape, the native cancel event or a button fires.
	const choose = useCallback((choice: () => void) => {
		if (settled.current) return;
		settled.current = true;
		choice();
	}, []);

	useIsomorphicLayoutEffect(() => {
		const opener = document.activeElement as HTMLElement | null;
		const node = dialog.current;
		if (node !== null && !node.open) {
			try {
				if (typeof node.showModal === "function") node.showModal();
				else node.setAttribute("open", "");
			} catch {
				node.setAttribute("open", "");
			}
		}
		cancel.current?.focus();
		return () => {
			if (node?.open === true) {
				try {
					node.close();
				} catch {
					// Already gone.
				}
			}
			if (opener !== null && opener.isConnected) opener.focus();
		};
	}, []);

	const onKeyDown = useCallback(
		(event: KeyboardEvent<HTMLDialogElement>) => {
			if (event.key === "Escape") {
				event.preventDefault();
				choose(props.onCancel);
				return;
			}
			if (event.key !== "Tab" || dialog.current === null) return;
			const focusable = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
			const first = focusable[0];
			const last = focusable[focusable.length - 1];
			if (first === undefined || last === undefined) return;
			if (event.shiftKey && document.activeElement === first) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && document.activeElement === last) {
				event.preventDefault();
				first.focus();
			}
		},
		[props.onCancel, choose],
	);

	return (
		<dialog
			ref={dialog}
			onCancel={(event) => {
				event.preventDefault();
				choose(props.onCancel);
			}}
			aria-modal="true"
			aria-labelledby={titleId}
			aria-describedby={props.children === undefined ? undefined : bodyId}
			onKeyDown={onKeyDown}
			data-rolebook-dialog=""
		>
			<h2 id={titleId}>{props.title}</h2>
			{props.children === undefined ? null : <div id={bodyId}>{props.children}</div>}
			<div>
				<button type="button" ref={cancel} onClick={() => choose(props.onCancel)}>
					{t("dialog.cancel")}
				</button>
				<button type="button" onClick={() => choose(props.onConfirm)}>
					{props.confirmLabel}
				</button>
			</div>
		</dialog>
	);
}

export interface Announcement {
	readonly tone: "status" | "alert";
	readonly text: string;
	/** Changes on every announcement, so an identical message is announced again. */
	readonly id: number;
}

/**
 * A polite status region and an assertive alert region for one component. An alert also takes
 * focus once (it is `tabIndex=-1`), so keyboard and screen-reader users land on the error.
 */
export function useAnnouncer(): {
	readonly announce: (tone: "status" | "alert", text: string) => void;
	readonly announceOutcome: (outcome: SharingMutationOutcome) => void;
	readonly announceKey: (tone: "status" | "alert", key: SharingMessageKey) => void;
	readonly clear: () => void;
	readonly regions: ReactNode;
} {
	const { t } = useSharingContext();
	const [current, setCurrent] = useState<Announcement | undefined>(undefined);
	const alert = useRef<HTMLDivElement>(null);
	const counter = useRef(0);
	/** The id of the last alert that took focus. An `<Activity>` runs the effect below on each reveal. */
	const focused = useRef(0);

	const announce = useCallback((tone: "status" | "alert", text: string) => {
		counter.current += 1;
		setCurrent({ tone, text, id: counter.current });
	}, []);
	const announceKey = useCallback(
		(tone: "status" | "alert", key: SharingMessageKey) => announce(tone, t(key)),
		[announce, t],
	);
	const announceOutcome = useCallback(
		(outcome: SharingMutationOutcome) => {
			const { tone, key } = describeOutcome(outcome);
			announce(tone, t(key));
		},
		[announce, t],
	);

	useEffect(() => {
		if (current?.tone !== "alert" || focused.current === current.id) return;
		focused.current = current.id;
		alert.current?.focus();
	}, [current]);

	// The text sits in a child keyed by the announcement id: a repeated identical message replaces
	// that node (a removal and an insertion in the live region), so assistive technology announces
	// it again instead of seeing no change.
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
	return { announce, announceOutcome, announceKey, clear: () => setCurrent(undefined), regions };
}

/** `YYYY-MM-DDTHH:mm` in local time, for `<input type="datetime-local">`. */
export function toLocalInput(time: number): string {
	const date = new Date(time);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A `datetime-local` value as a `Date`, or `undefined` when empty or invalid. */
export function fromLocalInput(value: string): Date | undefined {
	if (value.trim() === "") return undefined;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date : undefined;
}
