import {
	errorCode,
	hintsFrom,
	type SharingHint,
	type SharingResource,
	scopeKey,
	useSharingContext,
} from "@rolebook/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ViewClosedError } from "./scoped-sharing.js";
import { readPermissions } from "./shared-permissions.js";

export interface UseCanOptions {
	/**
	 * How long an answer is shown before it is read again. Default 30 000 ms. Kept between 1 000 ms
	 * and 2 147 483 647 ms (about 24.8 days, the longest timer); `NaN` is the default.
	 */
	readonly freshForMs?: number;
}

export interface UseCanResult {
	/** A UI hint, never a grant: the server authorizes every operation again. */
	readonly hint: SharingHint;
	readonly status: "loading" | "ready" | "unavailable";
	readonly code?: string;
	reload(): void;
}

interface Answer {
	readonly key: string;
	readonly hint: SharingHint;
	readonly status: "loading" | "ready" | "unavailable";
	readonly code?: string;
}

const useIsomorphicLayoutEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;
const DEFAULT_FRESH_FOR_MS = 30_000;
/** As the access store of `@rolebook/react`: no automatic re-read sooner than this. */
const MIN_AUTO_REFRESH_MS = 1_000;
/** The longest delay `setTimeout` keeps; a longer or infinite one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

function refreshDelay(freshForMs: number | undefined): number {
	if (freshForMs === undefined || Number.isNaN(freshForMs)) return DEFAULT_FRESH_FOR_MS;
	return Math.min(Math.max(freshForMs, MIN_AUTO_REFRESH_MS), MAX_TIMER_MS);
}

/**
 * Whether the session's actor may perform `action` on `resource`, as a hint for showing a
 * control. Inside `RolebookSharingProvider` only. The identity is the full composed scope
 * (actor, organization, policy, application context), the resource and the action: an answer read
 * under any other identity is discarded, and every re-read starts from `no_hint`. It is never
 * optimistic.
 *
 * Hooks on the same resource share a permissions read that is still in flight, whatever their
 * action. A read that started before a change, a `reload()` or a scope read is never joined after
 * it, and a settled answer is never reused.
 *
 * A read refused locally during scope verification or while Suspense hides the provider
 * resumes when the same view reopens. Server and network failures are not retried.
 */
export function useCan(
	resource: SharingResource,
	action: string,
	options: UseCanOptions = {},
): UseCanResult {
	const { client, scope, access } = useSharingContext();
	const freshForMs = refreshDelay(options.freshForMs);
	const target = useMemo(
		() => ({ type: resource.type, id: resource.id }),
		[resource.type, resource.id],
	);
	const resourceKey = useMemo(() => scopeKey(scope, target), [scope, target]);
	const key = `${resourceKey}\u0000${action}`;
	const [answer, setAnswer] = useState<Answer>({ key, hint: "no_hint", status: "loading" });
	const generation = useRef(0);
	// The identity this hook currently shows, as last committed. A `reload` retained from an
	// earlier render belongs to its own key: once the hook moved on, calling it reads nothing and
	// replaces nothing. Written in the commit phase only, so a render React discards (a suspended
	// transition) never moves it.
	const activeKey = useRef(key);
	useIsomorphicLayoutEffect(() => {
		activeKey.current = key;
	}, [key]);
	// Suspense can reopen the same view without changing its scope. Give the gate one stable
	// callback per hook, even if several reads are refused before it reopens.
	const interrupted = useRef(0);
	const [retry, setRetry] = useState<number>();
	const resume = useCallback(() => {
		if (interrupted.current === generation.current) setRetry(interrupted.current);
	}, []);

	// `after` is the change this read must follow; without it any read still in flight will do.
	const read = useCallback(
		(after?: object) => {
			if (activeKey.current !== key) return;
			const mine = ++generation.current;
			setAnswer({ key, hint: "no_hint", status: "loading" });
			let pending: ReturnType<typeof client.permissions>;
			try {
				pending = readPermissions(client, target, resourceKey, after);
			} catch (error) {
				pending = Promise.reject(error);
			}
			pending.then(
				(result) => {
					if (generation.current !== mine) return;
					const revision = result.ok === true ? result.permissions.sharingRevision : "";
					const hint = hintsFrom(result, { members: action }, target, revision).members;
					setAnswer({ key, hint, status: "ready" });
				},
				(error: unknown) => {
					if (generation.current !== mine) return;
					setAnswer({ key, hint: "no_hint", status: "unavailable", code: errorCode(error) });
					if (error instanceof ViewClosedError) {
						interrupted.current = mine;
						client.retryInterruptedAccess?.(error, resume);
					}
				},
			);
		},
		[client, target, action, key, resourceKey, resume],
	);
	const reload = useCallback(() => read({}), [read]);

	useEffect(() => {
		read();
		// A mutation invalidates hints even if nobody ever loaded a full access description.
		const unsubscribe = access.subscribe(resourceKey, (invalidation?: object) => {
			if (invalidation !== undefined) return read(invalidation);
			// Also follow clock expiry and stale notifications from older kit versions.
			const state = access.get(resourceKey);
			if (state.status === "stale") read(state);
		});
		return () => {
			generation.current += 1;
			unsubscribe();
		};
	}, [read, access, resourceKey]);

	// The reveal may also remove this hook, change its resource, or start a newer read.
	// Wait for the committed subscription and retry only the generation the gate resumed.
	useEffect(() => {
		if (retry === generation.current) read();
	}, [retry, read]);

	useEffect(() => {
		if (answer.key !== key || answer.status !== "ready") return;
		const timer = setTimeout(() => read(), freshForMs);
		return () => clearTimeout(timer);
	}, [answer, key, read, freshForMs]);

	if (answer.key !== key) return { hint: "no_hint", status: "loading", reload };
	return {
		hint: answer.hint,
		status: answer.status,
		...(answer.code === undefined ? {} : { code: answer.code }),
		reload,
	};
}
