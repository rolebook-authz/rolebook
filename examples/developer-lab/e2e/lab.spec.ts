import { join } from "node:path";
import { pathToFileURL } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Page } from "@playwright/test";

const url = pathToFileURL(join(import.meta.dirname, "../dist/rolebook-developer-lab.html")).href;

/** The opened lab. The test fails if the page logs an error or asks for anything but itself. */
const test = base.extend<{ lab: Page }>({
	lab: async ({ page }, use) => {
		const problems: string[] = [];
		page.on("console", (message) => {
			if (message.type() === "error" || message.type() === "warning") problems.push(message.text());
		});
		page.on("pageerror", (error) => problems.push(error.message));
		page.on("request", (request) => {
			if (request.url() !== url) problems.push(`Requested ${request.url()}`);
		});
		await page.goto(url);
		await use(page);
		expect(problems).toEqual([]);
	},
});

const open = (page: Page, tool: string) =>
	page.getByRole("navigation", { name: "Tools" }).getByRole("button", { name: tool }).click();
const output = (page: Page) => page.locator("[data-output]");

for (const adapter of ["Vercel AI SDK", "TanStack AI", "MCP server"]) {
	test(`${adapter}: filters a read, then refuses a rename after access is revoked`, async ({
		lab,
	}) => {
		await lab.getByLabel("Adapter").selectOption(adapter);
		await lab.getByRole("button", { name: "Read document" }).click();
		await expect(output(lab)).toContainText("Atlas launch plan");
		await expect(output(lab)).not.toContainText("$48,000");
		await expect(lab.locator('[data-field="budget"]')).toHaveText("$48,000");

		await lab.getByLabel("New title").fill("Changed title");
		await lab.getByRole("button", { name: "Propose rename" }).click();
		await expect(lab.getByRole("status")).toContainText("Waiting for review");
		await lab.getByRole("button", { name: "Revoke rename access" }).click();
		await lab.getByRole("button", { name: /and run$/ }).click();
		await expect(lab.getByRole("heading", { name: "Access denied" })).toBeVisible();
		await expect(lab.locator('[data-field="title"]')).toHaveText("Atlas launch plan");
	});
}

test("runs a confirmed rename once and resets", async ({ lab }) => {
	await lab.getByLabel("New title").fill("Changed title");
	await lab.getByRole("button", { name: "Propose rename" }).click();
	await lab.getByRole("button", { name: "Confirm and run" }).dblclick();
	await expect(lab.locator('[data-field="title"]')).toHaveText("Changed title");
	await expect(lab.getByRole("listitem").filter({ hasText: "Run rename" })).toHaveCount(1);
	await lab.getByRole("button", { name: "Reset" }).click();
	await expect(lab.locator('[data-field="title"]')).toHaveText("Atlas launch plan");
});

test("follows a decision from the review to the debugger and the graph", async ({ lab }) => {
	await open(lab, "Access review");
	await expect(lab.getByRole("button", { name: "Sam Diaz, Read budget: denied" })).toBeVisible();
	await lab
		.getByRole("button", { name: "Revoke viewer of the Design team, seen from Sam Diaz" })
		.click();
	await lab.getByRole("button", { name: "Sam Diaz, Read budget: allowed" }).click();

	await expect(lab.getByRole("heading", { level: 1 })).toBeFocused();
	await expect(lab.locator("[data-code]")).toHaveText("ALLOWED");
	await expect(lab.locator("[data-decider]")).toHaveText("owner");
	await lab.getByRole("button", { name: "Show owner in the graph" }).click();
	await expect(lab.getByRole("button", { name: "owner", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);

	await open(lab, "Access review");
	for (let step = 0; step < 3; step += 1)
		await lab.getByRole("button", { name: "Move 10 minutes" }).click();
	await expect(lab.getByRole("button", { name: "Sam Diaz, Read title: denied" })).toBeVisible();
});

test("uses the graph with the keyboard only", async ({ lab }) => {
	await open(lab, "Policy graph");
	const editor = lab.getByRole("button", { name: "editor", exact: true });
	await editor.focus();
	await lab.keyboard.press("Enter");
	await expect(editor).toHaveAttribute("aria-pressed", "true");
	await expect(editor).toBeFocused();
	await expect(lab.locator("[data-rules]")).toContainText("Inherited from viewer");
	const budget = lab.getByRole("button", { name: "× Read budget" });
	await budget.focus();
	await lab.keyboard.press("Space");
	await expect(lab.locator("[data-live]")).toHaveText("Maya Chen: denied");
});

test("shows and copies an install command", async ({ lab, context }) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await open(lab, "Packages");
	await lab.getByLabel("Package manager").selectOption("Bun");
	const command = lab.locator("#command");
	await expect(command).toHaveText(/^bun add @rolebook\/core@\d+$/);
	await lab.getByRole("button", { name: "Copy command" }).click();
	await expect(lab.getByRole("status")).toHaveText("Copied.");
	expect(await lab.evaluate(() => navigator.clipboard.readText())).toBe(
		await command.textContent(),
	);
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`every tool fits the screen and passes the accessibility checks in ${colorScheme} mode`, async ({
		lab,
	}) => {
		await lab.emulateMedia({ colorScheme });
		for (const tool of ["AI playground", "Debugger", "Access review", "Policy graph", "Packages"]) {
			await open(lab, tool);
			const overflow = await lab.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			);
			expect([tool, overflow]).toEqual([tool, 0]);
			const { violations } = await new AxeBuilder({ page: lab }).analyze();
			expect([tool, violations.map(({ id, nodes }) => [id, nodes[0]?.html])]).toEqual([tool, []]);
		}
	});
}
