import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { documentQuery } from "../client/document-query.ts";
import { DocumentPage } from "../components/DocumentPage.tsx";
import { NoOrganization, NotShared } from "../components/Notice.tsx";
import { getDocument, getPeople } from "../functions/documents.ts";

export const Route = createFileRoute("/_app/documents/$documentId")({
	loader: async ({ context, params }) => {
		const { scope } = context.viewer;
		if (scope === undefined) throw notFound();
		const answer = await context.queryClient.query(
			documentQuery(getDocument, scope, params.documentId),
		);
		if (answer.status === "not_found") throw notFound();
		// The session changed after `beforeLoad` read it. Start over, which reads it again.
		if (answer.status === "refused")
			throw redirect({ to: "/documents/$documentId", params, replace: true });
		return { title: answer.document.title };
	},
	head: ({ loaderData }) => ({
		meta: [{ title: `${loaderData?.title ?? "Not available"} · Shared documents` }],
	}),
	component: Page,
	notFoundComponent: Missing,
});

function Page() {
	const { session, viewer } = Route.useRouteContext();
	const { documentId } = Route.useParams();
	if (viewer.scope === undefined) return <NoOrganization />;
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
