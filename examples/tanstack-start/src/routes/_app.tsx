import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { AppFrame } from "../components/AppFrame.tsx";
import { getViewer, selectOrganization, signOut } from "../functions/session.ts";
import { EXPECTED_ACTOR_HEADER } from "../shared/scope.ts";

export const Route = createFileRoute("/_app")({
	// Convenience only: it picks the page to show. Every server function and server route decides
	// again from the session, because each can be called without this route.
	beforeLoad: async () => {
		const viewer = await getViewer();
		if (viewer === null) throw redirect({ to: "/login" });
		return { viewer };
	},
	component: Layout,
});

function Layout() {
	const { session, viewer } = Route.useRouteContext();
	const headers = viewer.scope && { [EXPECTED_ACTOR_HEADER]: viewer.scope.actor };
	return (
		<AppFrame
			viewer={viewer}
			session={session}
			onSelectOrganization={(organizationId) =>
				session.change(() =>
					selectOrganization({ data: { organizationId }, ...(headers && { headers }) }),
				)
			}
			onSignOut={() => session.change(() => signOut())}
		>
			<Outlet />
		</AppFrame>
	);
}
