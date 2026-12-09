/**
 * The demo's browser app. Everything it changes goes through `@rolebook/client` to the real
 * Sharing HTTP handler in `server.ts`; the kit's default intent store (localStorage serialized by
 * Web Locks) records each mutation. Started by `bun run --cwd packages/react demo`.
 *
 * Keeping the scope in step with the session (DESIGN.md): the session is a cookie shared by every
 * tab. A tab that switches identity announces it on a BroadcastChannel; every tab re-reads
 * `/demo/session` on that signal, on focus and when it becomes visible, and replaces its scope.
 * Until it has, every Sharing request it makes still asserts, on that same request, the session it
 * shows (`x-rolebook-demo-expected-session`). The demo server refuses (`UNAUTHENTICATED`, before
 * any sharing operation runs) when the cookie on that request says otherwise; the page then
 * resynchronizes. The cookie stays the only identity; the header is a consistency assertion.
 */
import { createIdempotencyKey, createSharingClient } from "@rolebook/client";
import {
	type ReactNode,
	StrictMode,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
	AuditLog,
	type DirectorySearch,
	InviteMember,
	MembersList,
	OwnershipTransfer,
	SharingProvider,
	type SharingResource,
	type SubjectRef,
	type SharingKitClient,
	useSharingAccess,
} from "../src/index.js";

interface TenantInfo {
	readonly id: string;
	readonly label: string;
	readonly project: string;
	readonly users: readonly { readonly id: string; readonly name: string }[];
}
interface Session {
	readonly tenantId: string;
	readonly userId: string;
}

const SESSION_CHANNEL = "rolebook-demo-session";
const POLICY = "demo-policy-v1";
/** The demo server keeps idempotency records for its lifetime; declare well under a real retention. */
const RETRY_WINDOW = { serverRetentionMs: 7 * 24 * 60 * 60 * 1000 };
const ROLES = [
	{ value: "viewer", label: "Viewer" },
	{ value: "editor", label: "Editor" },
	{ value: "manager", label: "Manager" },
];
const ACTIONS = {
	members: "manage_members",
	invitations: "manage_invitations",
	ownership: "transfer_ownership",
} as const;

/**
 * The application's directory, bound like the Sharing client to the session the page shows: the
 * same request asserts that session, and the demo server answers 401 (no rows) when the cookie on
 * that request belongs to another session. A refusal resynchronizes the page and shows no results.
 */
function sessionBoundDirectory(expected: Session, onMismatch: () => void): DirectorySearch {
	return async (query, { signal }) => {
		const response = await fetch(`/demo/directory?q=${encodeURIComponent(query)}`, {
			signal,
			headers: { [EXPECTED_SESSION_HEADER]: `${expected.tenantId}.${expected.userId}` },
		});
		if (response.status === 401) {
			onMismatch();
			throw new Error("the session changed in another tab");
		}
		if (!response.ok) throw new Error("directory unavailable");
		const people = (await response.json()) as { id: string; name: string; email: string }[];
		return people.map((person) => ({
			subject: { type: "user", id: person.id },
			label: person.name,
			detail: person.email,
		}));
	};
}

/**
 * Read an invitation link once and remove it from the address bar, so the token is never left in
 * history or rendered. The token lives only in React state, in memory, until the page goes away.
 */
function takeInvitationFromLocation(): { resource: SharingResource; token: string } | undefined {
	const match = /^#accept=project:([A-Za-z0-9_-]{1,128}):([A-Za-z0-9._-]{1,512})$/.exec(
		window.location.hash,
	);
	if (match === null) return undefined;
	window.history.replaceState(null, "", window.location.pathname);
	return { resource: { type: "project", id: match[1] as string }, token: match[2] as string };
}

function sameSession(a: Session | null | undefined, b: Session | null | undefined): boolean {
	return a?.tenantId === b?.tenantId && a?.userId === b?.userId;
}

async function readSession(): Promise<Session | null> {
	const response = await fetch("/demo/session", { cache: "no-store" });
	return (await response.json()) as Session | null;
}

/** Must match `EXPECTED_SESSION_HEADER` in `server.ts`. */
const EXPECTED_SESSION_HEADER = "x-rolebook-demo-expected-session";

/**
 * The real client, asserting on every request the session this page shows. When the cookie on that
 * same request belongs to another session, the server refuses before running anything and the page
 * resynchronizes. No separate pre-check request: the assertion and the credential travel together.
 */
function sessionBoundClient(expected: Session, onMismatch: () => void) {
	const bound = createSharingClient({
		baseUrl: "/api/sharing",
		headers: { [EXPECTED_SESSION_HEADER]: `${expected.tenantId}.${expected.userId}` },
	});
	const watched =
		<A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
		async (...args: A): Promise<R> => {
			try {
				return await call(...args);
			} catch (error) {
				if ((error as { code?: unknown } | null)?.code === "UNAUTHENTICATED") onMismatch();
				throw error;
			}
		};
	return {
		describeAccess: watched(bound.describeAccess),
		describeAccessDetails: watched(bound.describeAccessDetails),
		describeInheritedAccess: watched(bound.describeInheritedAccess),
		permissions: watched(bound.permissions),
		auditHistory: watched(bound.auditHistory),
		execute: watched(bound.execute),
	} satisfies SharingKitClient & Pick<typeof bound, "execute">;
}

function App(): ReactNode {
	const [tenants, setTenants] = useState<readonly TenantInfo[]>([]);
	const [session, setSession] = useState<Session | undefined>(undefined);
	const [announcement, setAnnouncement] = useState("");
	const sessionRef = useRef(session);
	sessionRef.current = session;
	const channel = useRef<BroadcastChannel | undefined>(undefined);
	const [invitation, setInvitation] = useState(takeInvitationFromLocation);
	useEffect(() => {
		// A link opened in an already-loaded page changes only the fragment.
		const onHash = () => {
			const taken = takeInvitationFromLocation();
			if (taken !== undefined) setInvitation(taken);
		};
		window.addEventListener("hashchange", onHash);
		return () => window.removeEventListener("hashchange", onHash);
	}, []);
	const selectId = useId();

	useEffect(() => {
		void (async () => {
			const list = (await (await fetch("/demo/tenants")).json()) as TenantInfo[];
			setTenants(list);
			const current = (await (await fetch("/demo/session")).json()) as Session | null;
			setSession(current ?? undefined);
		})();
	}, []);

	const nameOf = useCallback(
		(next: Session) => {
			const tenant = tenants.find((item) => item.id === next.tenantId);
			const user = tenant?.users.find((item) => item.id === next.userId);
			return `${user?.name ?? next.userId} in ${tenant?.label ?? next.tenantId}`;
		},
		[tenants],
	);

	// Adopt the session the server holds now, if it is not the one this page shows.
	const resync = useCallback(
		async (refused = false) => {
			const current = await readSession();
			if (sameSession(current, sessionRef.current)) return;
			sessionRef.current = current ?? undefined;
			setSession(current ?? undefined);
			const prefix = refused
				? "Your session changed in another tab, so the server refused this page's request before running it."
				: "Session changed in another tab.";
			setAnnouncement(
				current === null
					? `${prefix} You are signed out.`
					: `${prefix} Now acting as ${nameOf(current)}.`,
			);
		},
		[nameOf],
	);

	useEffect(() => {
		const signal =
			typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(SESSION_CHANNEL);
		channel.current = signal;
		if (signal !== undefined) signal.onmessage = () => void resync();
		const onFocus = () => void resync();
		const onVisible = () => {
			if (document.visibilityState === "visible") void resync();
		};
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			signal?.close();
			channel.current = undefined;
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [resync]);

	const switchTo = async (value: string) => {
		const [tenantId, userId] = value.split(".") as [string, string];
		const response = await fetch("/demo/session", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ tenantId, userId }),
		});
		if (!response.ok) return;
		const next = { tenantId, userId };
		sessionRef.current = next;
		setSession(next);
		setAnnouncement(`Now acting as ${nameOf(next)}.`);
		channel.current?.postMessage({ changed: true });
	};

	const tenant = tenants.find((item) => item.id === session?.tenantId);
	return (
		<main>
			<h1>Rolebook sharing demo</h1>
			<p>
				<label htmlFor={selectId}>Acting as</label>{" "}
				<select
					id={selectId}
					value={session === undefined ? "" : `${session.tenantId}.${session.userId}`}
					onChange={(event) => void switchTo(event.currentTarget.value)}
				>
					<option value="" disabled>
						Choose a person
					</option>
					{tenants.map((item) => (
						<optgroup key={item.id} label={item.label}>
							{item.users.map((user) => (
								<option key={user.id} value={`${item.id}.${user.id}`}>
									{user.name}
								</option>
							))}
						</optgroup>
					))}
				</select>
			</p>
			<output aria-live="polite" data-demo-session="">
				{announcement}
			</output>
			{invitation === undefined ? null : (
				<AcceptInvitation
					invitation={invitation}
					session={session}
					onMismatch={() => void resync(true)}
				/>
			)}
			{session === undefined || tenant === undefined ? null : (
				<Workspace session={session} tenant={tenant} onMismatch={() => void resync(true)} />
			)}
		</main>
	);
}

function Workspace({
	session,
	tenant,
	onMismatch,
}: {
	session: Session;
	tenant: TenantInfo;
	onMismatch: () => void;
}): ReactNode {
	const mismatch = useRef(onMismatch);
	mismatch.current = onMismatch;
	const boundClient = useMemo(
		() => sessionBoundClient(session, () => mismatch.current()),
		[session.tenantId, session.userId],
	);
	const searchDirectory = useMemo(
		() => sessionBoundDirectory(session, () => mismatch.current()),
		[session.tenantId, session.userId],
	);
	const resource = useMemo(() => ({ type: "project", id: tenant.project }), [tenant.project]);
	const names = useMemo(() => new Map(tenant.users.map((user) => [user.id, user.name])), [tenant]);
	const describeSubject = useMemo(
		() => (subject: SubjectRef) => names.get(subject.id) ?? `${subject.type}:${subject.id}`,
		[names],
	);
	return (
		<SharingProvider
			client={boundClient}
			messages={{
				"error.UNAUTHENTICATED":
					"The server refused this request before running the sharing operation; this page now shows the new session.",
			}}
			scope={{ actor: `user:${session.userId}`, tenant: session.tenantId, policy: POLICY }}
			actions={ACTIONS}
			retryWindow={RETRY_WINDOW}
			searchDirectory={searchDirectory}
			describeSubject={describeSubject}
			acknowledgeDuplicateRisk={() =>
				window.confirm(
					"This change may already have been applied. Allow sending it again with a new key anyway?",
				)
			}
			onInvitationIssued={({ resource: invited, token }) => ({
				copyLink: () =>
					navigator.clipboard.writeText(
						`${window.location.origin}/#accept=${invited.type}:${invited.id}:${token}`,
					),
			})}
		>
			<h2>
				Project “{tenant.project}” in {tenant.label}
			</h2>
			<PermissionHints resource={resource} />
			<FaultSwitch />
			<MembersList resource={resource} roles={ROLES} resourceLabel={`Project ${tenant.project}`} />
			<InviteMember resource={resource} roles={ROLES} />
			<OwnershipTransfer resource={resource} formerOwnerRoles={ROLES} />
			<AuditLog resource={resource} pageSize={3} />
		</SharingProvider>
	);
}

/** Shows the cached access state and the three tri-state hints the components act on. */
function PermissionHints({ resource }: { resource: SharingResource }): ReactNode {
	const { state } = useSharingAccess(resource);
	const headingId = useId();
	const hints = state.status === "fresh" || state.status === "stale" ? state.hints : undefined;
	return (
		<section aria-labelledby={headingId} data-demo-hints="">
			<h3 id={headingId}>Permission hints</h3>
			<dl>
				<dt>Access description</dt>
				<dd data-hint="status">{state.status}</dd>
				<dt>Manage members</dt>
				<dd data-hint="members">{hints?.members ?? "no_hint"}</dd>
				<dt>Manage invitations</dt>
				<dd data-hint="invitations">{hints?.invitations ?? "no_hint"}</dd>
				<dt>Transfer ownership</dt>
				<dd data-hint="ownership">{hints?.ownership ?? "no_hint"}</dd>
			</dl>
			<p>Hints only choose which controls to show. The server decides every change.</p>
		</section>
	);
}

function FaultSwitch(): ReactNode {
	const [armed, setArmed] = useState(false);
	return (
		<p>
			<button
				type="button"
				onClick={async () => {
					await fetch("/demo/fault", { method: "POST" });
					setArmed(true);
				}}
			>
				Lose the response to the next change
			</button>{" "}
			<output aria-live="polite">
				{armed ? "The next change will be applied, but its response will be lost." : ""}
			</output>
		</p>
	);
}

/**
 * The recipient's side of an invitation link. It calls `execute({ kind: "acceptInvitation" })`
 * directly: the kit does not send bearer tokens. One idempotency key is kept for the page, so
 * pressing the button again retries the same acceptance.
 */
function AcceptInvitation({
	invitation,
	session,
	onMismatch,
}: {
	invitation: { resource: SharingResource; token: string };
	session: Session | undefined;
	onMismatch: () => void;
}): ReactNode {
	const mismatch = useRef(onMismatch);
	mismatch.current = onMismatch;
	const bound = useMemo(
		() =>
			session === undefined ? undefined : sessionBoundClient(session, () => mismatch.current()),
		[session?.tenantId, session?.userId],
	);
	const key = useRef(createIdempotencyKey());
	const headingId = useId();
	const [result, setResult] = useState<{ tone: "status" | "alert"; text: string } | undefined>();
	const alert = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (result?.tone === "alert") alert.current?.focus();
	}, [result]);
	const accept = async () => {
		try {
			if (bound === undefined) {
				setResult({ tone: "alert", text: "Choose who you are above first." });
				return;
			}
			const answer = await bound.execute({
				kind: "acceptInvitation",
				resource: invitation.resource,
				token: invitation.token,
				idempotencyKey: key.current,
			});
			setResult(
				answer.ok
					? { tone: "status", text: "Invitation accepted. You now have access." }
					: { tone: "alert", text: `The invitation could not be accepted (${answer.code}).` },
			);
		} catch {
			setResult({
				tone: "alert",
				text: "We could not confirm the acceptance. Press Accept again to retry it.",
			});
		}
	};
	return (
		<section aria-labelledby={headingId} data-demo-accept="">
			<h2 id={headingId}>Invitation to project “{invitation.resource.id}”</h2>
			<p>Sign in as the invited person above, then accept.</p>
			<button type="button" onClick={() => void accept()}>
				Accept invitation
			</button>
			<output aria-live="polite">{result?.tone === "status" ? result.text : ""}</output>
			<div role="alert" tabIndex={-1} ref={alert}>
				{result?.tone === "alert" ? result.text : ""}
			</div>
		</section>
	);
}

const root = document.getElementById("root");
if (root !== null) {
	createRoot(root).render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
}
