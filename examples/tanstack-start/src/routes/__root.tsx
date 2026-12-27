import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import type { ScopeSession } from "../client/scope-session.ts";
import styles from "../styles.css?url";

export const Route = createRootRouteWithContext<{
	readonly queryClient: QueryClient;
	readonly session: ScopeSession;
}>()({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ name: "color-scheme", content: "light dark" },
			{ title: "Shared documents" },
		],
		links: [
			{ rel: "stylesheet", href: styles },
			{ rel: "icon", href: "data:," },
		],
	}),
	// Every page depends on the session, so no cache may keep one.
	headers: () => ({ "cache-control": "no-store" }),
	component: Shell,
});

function Shell() {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<Outlet />
				<Scripts />
			</body>
		</html>
	);
}
