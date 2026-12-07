// Browser flows against the running demo (`example/server.ts`), which uses the real Sharing HTTP
// handler. One worker: every test resets the shared demo server first.
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.ROLEBOOK_DEMO_PORT ?? 4593);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
	testDir: ".",
	testMatch: "*.spec.ts",
	fullyParallel: false,
	workers: 1,
	forbidOnly: Boolean(process.env.CI),
	retries: 0,
	reporter: process.env.CI ? [["list"]] : "list",
	use: { baseURL, trace: "retain-on-failure" },
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
	webServer: {
		command: `bun example/server.ts --port ${port}`,
		cwd: "..",
		url: `${baseURL}/demo/tenants`,
		reuseExistingServer: !process.env.CI,
		timeout: 60_000,
	},
});
