import { baseScopeKey } from "@rolebook/react/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { documentQuery, type Load } from "../client/document-query.ts";
import type { ScopeSession } from "../client/scope-session.ts";
import type { DocumentAnswer, PeopleAnswer } from "../shared/answers.ts";
import type { ViewScope } from "../shared/scope.ts";
import { NotShared } from "./Notice.tsx";
import { SharePanel } from "./SharePanel.tsx";

export interface DocumentPageProps {
	readonly id: string;
	readonly scope: ViewScope;
	readonly session: ScopeSession;
	readonly loadDocument: Load<DocumentAnswer>;
	readonly loadPeople: Load<PeopleAnswer>;
}

export function DocumentPage(props: DocumentPageProps) {
	const { id, scope, session } = props;
	const { data, isError, refetch } = useQuery(documentQuery(props.loadDocument, scope, id));
	const refused = data?.status === "refused";
	useEffect(() => {
		// The server no longer agrees with this page about who is looking: start over.
		if (refused) void session.change();
	}, [refused, session]);

	if (data?.status === "not_found") return <NotShared onCheckAgain={() => void refetch()} />;
	if (data?.status !== "ok")
		return isError ? (
			<p role="alert">The document could not be loaded. Reload the page to try again.</p>
		) : (
			<output>Loading…</output>
		);
	const { document } = data;
	return (
		<div className="desk">
			<article aria-labelledby="document-title">
				<p className="letterhead">{document.organization}</p>
				<h1 id="document-title">{document.title}</h1>
				<p>{document.body}</p>
				<footer>{document.canManage ? "You own this document" : "Shared with you to read"}</footer>
			</article>
			{document.canManage ? (
				<SharePanel
					// A new viewer or organization gets a new panel, with nothing left from the last one.
					key={baseScopeKey(scope)}
					document={document}
					scope={scope}
					session={session}
					loadPeople={props.loadPeople}
				/>
			) : null}
		</div>
	);
}
