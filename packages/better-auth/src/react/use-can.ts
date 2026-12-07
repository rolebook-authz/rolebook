import {
	errorCode,
	hintsFrom,
	type SharingHint,
	type SharingResource,
	scopeKey,
	useSharingContext,
} from "@rolebook/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface UseCanOptions {
	/** How long an answer is shown before it is read again. Default 30 000 ms. */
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

const DEFAULT_FRESH_FOR_MS = 30_000;

/**
 * Whether the session's actor may perform `action` on `resource`, as a hint for showing a
 * control. Inside `RolebookSharingProvider` only. The identity is the full composed scope
 * (actor, organization, policy, application context), the resource and the action: an answer read
 * under any other identity is discarded, and every re-read starts from `no_hint`. It is never
 * optimistic.
 */
export function useCan(
	resource: SharingResource,
	action: string,
	options: UseCanOptions = {},
): UseCanResult {
	const { client, scope, access } = useSharingContext();
	const freshForMs = options.freshForMs ?? DEFAULT_FRESH_FOR_MS;
	const target = useMemo(
		() => ({ type: resource.type, id: resource.id }),
		[resource.type, resource.id],
	);
	const resourceKey = useMemo(() => scopeKey(scope, target), [scope, target]);
	const key = `${resourceKey}\u0000${action}`;
	const [answer, setAnswer] = useState<Answer>({ key, hint: "no_hint", status: "loading" });
	const generation = useRef(0);

	const read = useCallback(() => {
		const mine = ++generation.current;
		setAnswer({ key, hint: "no_hint", status: "loading" });
		let pending: ReturnType<typeof client.permissions>;
		try {
			pending = client.permissions({ resource: target });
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
			},
		);
	}, [client, target, action, key]);

	useEffect(() => {
		read();
		// A mutation through the kit invalidates the access entry of this resource (it turns stale
		// before it is read again): read the hint again too.
		const unsubscribe = access.subscribe(resourceKey, () => {
			if (access.get(resourceKey).status === "stale") read();
		});
		return () => {
			generation.current += 1;
			unsubscribe();
		};
	}, [read, access, resourceKey]);

	useEffect(() => {
		if (answer.key !== key || answer.status !== "ready") return;
		const timer = setTimeout(read, freshForMs);
		return () => clearTimeout(timer);
	}, [answer, key, read, freshForMs]);

	if (answer.key !== key) return { hint: "no_hint", status: "loading", reload: read };
	return {
		hint: answer.hint,
		status: answer.status,
		...(answer.code === undefined ? {} : { code: answer.code }),
		reload: read,
	};
}
