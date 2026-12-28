// Opens the built file from disk, as a developer does. There is no server, and the browser is offline.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
	testDir: ".",
	testMatch: "*.spec.ts",
	forbidOnly: Boolean(process.env.CI),
	retries: 0,
	reporter: "list",
	use: { actionTimeout: 5_000, offline: true, trace: "retain-on-failure" },
	projects: [
		{ name: "desktop", use: { ...devices["Desktop Chrome"] } },
		{ name: "mobile", use: { ...devices["Pixel 7"] } },
	],
});
