import { type ReactNode, useState, useSyncExternalStore } from "react";
import type { ScopeSession } from "../client/scope-session.ts";
import type { Viewer } from "../shared/answers.ts";

const TONES = 4;

/** Gives an organization the same accent colour on every page, so a switch is easy to see. */
function toneOf(name: string): number {
	return [...name].reduce((sum, character) => sum + (character.codePointAt(0) ?? 0), 0) % TONES;
}

export interface AppFrameProps {
	readonly viewer: Viewer;
	readonly session: ScopeSession;
	readonly onSelectOrganization: (organizationId: string) => Promise<void>;
	readonly onSignOut: () => Promise<void>;
	readonly children: ReactNode;
}

/** The header and the page. The page is taken away for as long as the scope is changing. */
export function AppFrame(props: AppFrameProps) {
	const { viewer, session } = props;
	const changing = useSyncExternalStore(session.subscribe, session.isChanging, () => false);
	const [problem, setProblem] = useState<string>();
	const attempt = (change: () => Promise<void>, failed: string) => {
		setProblem(undefined);
		change().catch(() => setProblem(failed));
	};
	const active = viewer.organizations.find(({ id }) => id === viewer.scope?.tenant);
	return (
		<div className="frame" data-tone={active && toneOf(active.name)}>
			<header>
				<p className="brand">Shared documents</p>
				<nav aria-label="Organization">
					{viewer.organizations.map(({ id, name }) => (
						<button
							key={id}
							type="button"
							aria-pressed={id === active?.id}
							// Not `disabled`, which would drop keyboard focus in the middle of the change.
							aria-disabled={changing}
							onClick={() => {
								if (id !== active?.id)
									attempt(
										() => props.onSelectOrganization(id),
										`Couldn’t switch to ${name}. Try again.`,
									);
							}}
						>
							{name}
						</button>
					))}
				</nav>
				<div className="account">
					<span>{viewer.name}</span>
					<button
						type="button"
						aria-disabled={changing}
						onClick={() =>
							attempt(props.onSignOut, "Couldn’t sign you out. You may still be signed in.")
						}
					>
						Sign out
					</button>
				</div>
			</header>
			<output className="rolebook-visually-hidden" aria-live="polite">
				{changing ? "Loading" : active && `Showing ${active.name}`}
			</output>
			<p role="alert" className="problem">
				{problem}
			</p>
			<main aria-busy={changing}>{changing ? null : props.children}</main>
		</div>
	);
}
