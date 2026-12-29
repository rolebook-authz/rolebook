import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { documentQuery } from "../client/document-query.ts";
import { DocumentPage } from "../components/DocumentPage.tsx";
import { NoOrganization, NotShared } from "../components/Notice.tsx";
import { getDocument, getPeople } from "../functions/documents.ts";
import { isDocumentId } from "../shared/document.ts";

export const Route = createFileRoute("/_app/documents/$documentId")({
	loader: async ({ context, params }) => {
		const { scope } = context.viewer;
		if (scope === undefined || !isDocumentId(params.documentId)) throw notFound();
		const query = documentQuery(getDocument, scope, params.documentId);
		const answer = await context.queryClient.query(query);
		if (answer.status === "not_found") throw notFound();
		// The session changed after `beforeLoad` read it. Start over, which reads it again.
		if (answer.status === "refused") {
			context.queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
			throw redirect({ to: "/documents/$documentId", params, replace: true });
		}
		// Nothing is returned. The router keeps loader data after a later load of the route fails, so
		// the document stays in the Query cache only, which every change of scope empties.
	},
	// The same for every document, for the same reason: the title outlives the access to it.
	head: () => ({ meta: [{ title: "Document · Shared documents" }] }),
	component: Page,
	notFoundComponent: Missing,
});

function Page() {
	const { session, viewer } = Route.useRouteContext();
	const { documentId } = Route.useParams();
	if (viewer.scope === undefined || !isDocumentId(documentId)) return <Missing />;
	return (
		<DocumentPage
			id={documentId}
			scope={viewer.scope}
			session={session}
			loadDocument={getDocument}
			loadPeople={getPeople}
		/>
	);
}

function Missing() {
	const { session, viewer } = Route.useRouteContext();
	return viewer.scope === undefined ? (
		<NoOrganization />
	) : (
		<NotShared onCheckAgain={() => void session.change()} />
	);
}
