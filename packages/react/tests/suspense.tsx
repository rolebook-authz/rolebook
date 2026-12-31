import { type ReactNode, Suspense } from "react";

/**
 * A `<Suspense>` boundary that can suspend again after its children were shown: React then hides them
 * behind the fallback, and keeps their state. Works the same in React 18 and 19.
 */
export function suspendable() {
	let waiting: Promise<void> | undefined;
	let end: (() => void) | undefined;
	function Sibling({ suspend }: { readonly suspend: boolean }): ReactNode {
		if (suspend && waiting !== undefined) throw waiting;
		return null;
	}
	return {
		boundary: (children: ReactNode, suspend = false): ReactNode => (
			<Suspense fallback={<p data-fallback="">Waiting</p>}>
				{children}
				<Sibling suspend={suspend} />
			</Suspense>
		),
		/** Call before rendering `boundary(children, true)`. */
		suspend() {
			waiting = new Promise((resolve) => {
				end = resolve;
			});
		},
		/** What the sibling waits for arrives: React shows the children again by itself. */
		resume() {
			waiting = undefined;
			end?.();
		},
	};
}

/** Whether the fallback is on screen. */
export const fallbackShown = (within: Element): boolean =>
	within.querySelector("[data-fallback]") !== null;
