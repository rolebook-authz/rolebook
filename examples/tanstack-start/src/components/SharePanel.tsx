import {
	MembersList,
	SharingProvider,
	type SubjectRef,
	useAnnouncer,
	useSharingAccess,
	useSharingMutations,
} from "@rolebook/react";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { type Load, peopleQuery } from "../client/document-query.ts";
import type { ScopeSession } from "../client/scope-session.ts";
import { createScopedSharingClient } from "../client/sharing-client.ts";
import type { PeopleAnswer } from "../shared/answers.ts";
import {
	DOCUMENT_ACTIONS,
	DOCUMENT_TYPE,
	type DocumentView,
	VIEWER_ROLE,
} from "../shared/document.ts";
import type { ViewScope } from "../shared/scope.ts";

type People = Extract<PeopleAnswer, { status: "ok" }>["people"];
const NOBODY: People = [];

export interface SharePanelProps {
	readonly document: DocumentView;
	readonly scope: ViewScope;
	readonly session: ScopeSession;
	readonly loadPeople: Load<PeopleAnswer>;
}

/** Who can open the document. Every change goes through `/api/sharing`, which decides again. */
export function SharePanel(props: SharePanelProps) {
	const { document, scope, session } = props;
	const { data } = useQuery(peopleQuery(props.loadPeople, scope, document.id));
	const people = data?.status === "ok" ? data.people : NOBODY;
	const refused = data?.status === "refused";
	useEffect(() => {
		if (refused) void session.change();
	}, [refused, session]);

	const client = useMemo(
		() => createScopedSharingClient({ scope, onRefused: () => void session.change() }),
		[scope.actor, scope.tenant, session],
	);
	const describeSubject = useCallback(
		({ id }: SubjectRef) => {
			const name = people.find((person) => person.id === id)?.name;
			if (name === undefined) return `Someone not in ${document.organization}`;
			return id === scope.actor ? `${name} (you)` : name;
		},
		[people, document.organization, scope.actor],
	);
	return (
		<aside className="sharing" aria-label="Sharing">
			<SharingProvider
				client={client}
				scope={scope}
				actions={DOCUMENT_ACTIONS}
				describeSubject={describeSubject}
			>
				<GrantViewer documentId={document.id} people={people} />
				<MembersList
					resource={{ type: DOCUMENT_TYPE, id: document.id }}
					resourceLabel={document.title}
					allowExpiry={false}
				/>
			</SharingProvider>
		</aside>
	);
}

/**
 * Gives someone in the organization the viewer role at once. The kit's own `InviteMember` sends an
 * invitation instead, which needs a way to deliver it.
 */
function GrantViewer(props: { readonly documentId: string; readonly people: People }) {
	const resource = { type: DOCUMENT_TYPE, id: props.documentId };
	const { state } = useSharingAccess(resource);
	const mutations = useSharingMutations(resource);
	const announcer = useAnnouncer();
	const [chosen, setChosen] = useState("");

	const access = state.status === "fresh" || state.status === "stale" ? state.access : undefined;
	const holders = new Set(
		access && [access.owner.subject.id, ...access.members.map(({ subject }) => subject.id)],
	);
	const candidates = access ? props.people.filter(({ id }) => !holders.has(id)) : NOBODY;
	const selected = candidates.find(({ id }) => id === chosen) ?? candidates[0];
	const ready =
		state.status === "fresh" &&
		state.hints.members === "allowed" &&
		selected !== undefined &&
		!mutations.busy;

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!ready) return;
		announcer.announceOutcome(
			await mutations.submit({
				kind: "grantRole",
				resource,
				subject: { type: "user", id: selected.id },
				role: VIEWER_ROLE.value,
			}),
		);
	};
	return (
		<section aria-labelledby="grant-title">
			<h2 id="grant-title">Share this document</h2>
			<form onSubmit={(event) => void submit(event)}>
				<label className="field">
					Person
					<select
						value={selected?.id ?? ""}
						onChange={(event) => setChosen(event.currentTarget.value)}
					>
						{candidates.map(({ id, name }) => (
							<option key={id} value={id}>
								{name}
							</option>
						))}
						{access && candidates.length === 0 ? (
							<option value="">Everyone already has access</option>
						) : null}
					</select>
				</label>
				<button type="submit" className="primary" aria-disabled={!ready}>
					Let them read it
				</button>
			</form>
			{announcer.regions}
		</section>
	);
}
