import { createFileRoute, redirect } from "@tanstack/react-router";
import { SignInPage } from "../components/SignInPage.tsx";
import { getViewer } from "../functions/session.ts";

export const Route = createFileRoute("/login")({
	beforeLoad: async () => {
		if ((await getViewer()) !== null) throw redirect({ to: "/" });
	},
	head: () => ({ meta: [{ title: "Sign in · Shared documents" }] }),
	component: Login,
});

function Login() {
	const { session } = Route.useRouteContext();
	return <SignInPage session={session} />;
}
