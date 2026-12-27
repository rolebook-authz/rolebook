import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	// `.env` files are never loaded: the secret comes from the process environment only.
	envDir: false,
	plugins: [
		tanstackStart({
			importProtection: {
				// Fail in development too, not only in a production build.
				behavior: "error",
				client: {
					specifiers: [
						/^node:/,
						/^bun:/,
						/^@rolebook\/(?:core|server|sharing|sharing-better-auth|sharing-sqlite)(?:\/|$)/,
					],
				},
			},
		}),
		viteReact(),
	],
	environments: {
		ssr: {
			resolve: {
				// Workspace packages are symlinks, which Vite would bundle. Load them from
				// `node_modules` at run time, as an application that installed them would.
				external: [
					"@rolebook/core",
					"@rolebook/server",
					"@rolebook/sharing",
					"@rolebook/sharing-better-auth",
					"@rolebook/sharing-sqlite",
				],
			},
		},
	},
});
