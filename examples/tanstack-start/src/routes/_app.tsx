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
	// From the viewer, not the scope: someone without an active organization can choose one too.
	const headers = { [EXPECTED_ACTOR_HEADER]: viewer.id };
	return (
		<AppFrame
			viewer={viewer}
			session={session}
			onSelectOrganization={(organizationId) =>
				session.change(async () => {
					const input = { data: { organizationId }, headers };
					if (!(await selectOrganization(input))) throw new Error("The switch was refused");
				})
			}
			onSignOut={() => session.change(() => signOut())}
		>
			<Outlet />
		</AppFrame>
	);
}
