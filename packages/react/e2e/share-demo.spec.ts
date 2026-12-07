import { expect, type Locator, type Page, test } from "@playwright/test";

const INTENT_PREFIX = "rolebook.react.intent.v1:";

test.beforeEach(async ({ request }) => {
	await request.post("/demo/reset");
});

async function actAs(page: Page, name: string): Promise<void> {
	await page.getByLabel("Acting as").selectOption({ label: name });
	await expect(page.locator("output[data-demo-session]")).toContainText(`Now acting as ${name}`);
}

async function openAs(page: Page, name: string): Promise<void> {
	await page.goto("/");
	await actAs(page, name);
}

function members(page: Page): Locator {
	return page.locator("section[data-rolebook-members]");
}

function hint(page: Page, name: string): Locator {
	return page.locator(`[data-demo-hints] dd[data-hint="${name}"]`);
}

/** The polite status region of one kit section. */
function status(section: Locator): Locator {
	return section.locator("output[data-rolebook-status]").first();
}

/** The focusable alert region of one kit section. */
function alertOf(section: Locator): Locator {
	return section.locator("[role=alert][data-rolebook-alert]").first();
}

async function executes(page: Page): Promise<number> {
	return ((await (await page.request.get("/demo/stats")).json()) as { executes: number }).executes;
}

async function intentRecords(page: Page): Promise<Record<string, string>> {
	return page.evaluate((prefix) => {
		const found: Record<string, string> = {};
		for (let index = 0; index < localStorage.length; index += 1) {
			const key = localStorage.key(index);
			if (key?.startsWith(prefix)) found[key] = localStorage.getItem(key) ?? "";
		}
		return found;
	}, INTENT_PREFIX);
}

async function loseNextResponse(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Lose the response to the next change" }).click();
	await expect(
		page.getByText("The next change will be applied, but its response will be lost."),
	).toBeVisible();
}

test("owner: fresh hints, labelled table, and a keyboard-only revoke dialog", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	await expect(hint(page, "status")).toHaveText("fresh");
	await expect(hint(page, "members")).toHaveText("allowed");
	await expect(hint(page, "ownership")).toHaveText("allowed");
	const list = members(page);
	await expect(list.locator("caption")).toHaveText("Owner and members of Project roadmap");
	await expect(list.getByLabel("Role for Vik Viewer")).toHaveValue("viewer");

	const opener = list.getByRole("button", { name: "Remove Vik Viewer" });
	await opener.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog", { name: "Remove Vik Viewer?" });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("button", { name: "Remove Vik Viewer" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await expect(dialog.getByRole("button", { name: "Remove Vik Viewer" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(opener).toBeFocused();
	expect(await executes(page)).toBe(0);

	await page.keyboard.press("Enter");
	await page.keyboard.press("Tab");
	await page.keyboard.press("Enter");
	await expect(status(list)).toHaveText("Done.");
	await expect(list.getByRole("rowheader", { name: "Vik Viewer" })).toHaveCount(0);
});

test("role and expiry changes, then paged audit with focus on the first older event", async ({
	page,
}) => {
	await openAs(page, "Olivia Owner");
	const list = members(page);
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	await list.getByLabel("Access end for Vik Viewer", { exact: true }).fill("2030-01-01T10:00");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(status(list)).toHaveText("Done.");
	await expect(list.getByLabel("Role for Vik Viewer")).toHaveValue("editor");
	await expect(list.getByLabel("Access end for Vik Viewer", { exact: true })).toHaveValue(
		"2030-01-01T10:00",
	);

	await list.getByLabel("Remove access end for Eden Editor").check();
	await list.getByRole("button", { name: "Save changes for Eden Editor" }).click();
	await expect(status(list)).toHaveText("Done.");
	await expect(list.getByLabel("Access end for Eden Editor", { exact: true })).toHaveValue("");

	await list.getByLabel("Role for Mateo Manager").selectOption("viewer");
	await list.getByRole("button", { name: "Save changes for Mateo Manager" }).click();
	await expect(status(list)).toHaveText("Done.");
	await list.getByRole("button", { name: "Remove Mateo Manager" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Remove Mateo Manager" }).click();
	await expect(status(list)).toHaveText("Done.");

	const audit = page.locator("section[data-rolebook-audit]");
	await expect(audit.locator("li")).toHaveCount(3);
	await expect(audit.locator("li").first()).toContainText("Olivia Owner removed Mateo Manager");
	await audit.getByRole("button", { name: "Load older activity" }).click();
	await expect(audit.locator("li")).toHaveCount(5);
	await expect(audit.locator("li").nth(3)).toBeFocused();
	await expect(audit.locator("li").nth(3)).toContainText("changed the role of Vik Viewer");
	await expect(audit.locator("time").first()).toHaveAttribute("datetime", /^\d{4}-\d\d-\d\dT/);
});

test("invitation: one-time copy, token never rendered or stored, accepted by the invitee", async ({
	page,
	context,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await openAs(page, "Olivia Owner");
	const invite = page.locator("section[data-rolebook-invite]");
	await invite.getByLabel("Email address").fill("nia@acme.test");
	await invite.getByLabel("Role").selectOption("viewer");
	await invite.getByRole("button", { name: "Send invitation" }).click();
	await expect(status(invite)).toHaveText("Invitation created.");
	await invite.getByRole("button", { name: "Copy invitation link" }).click();
	await expect(status(invite)).toHaveText("Invitation link copied. It cannot be shown again.");
	await expect(invite.getByRole("button", { name: "Copy invitation link" })).toHaveCount(0);

	const link = await page.evaluate(() => navigator.clipboard.readText());
	const token = /#accept=project:roadmap:([A-Za-z0-9._-]+)$/.exec(link)?.[1] ?? "";
	expect(token.length).toBeGreaterThan(20);
	expect(await page.content()).not.toContain(token);
	const stored = JSON.stringify(
		await page.evaluate(() => ({ ...localStorage, ...sessionStorage })),
	);
	expect(stored).not.toContain(token);
	expect(stored).not.toContain("nia@acme.test");
	await expect(members(page).getByText("Invitation to nia@acme.test as Viewer")).toBeVisible();

	await page.goto(link);
	await expect(page.locator("section[data-demo-accept]")).toBeVisible();
	expect(new URL(page.url()).hash).toBe("");
	expect(await page.content()).not.toContain(token);
	await actAs(page, "Nia Newcomer");
	await page.getByRole("button", { name: "Accept invitation" }).click();
	await expect(page.locator("section[data-demo-accept] output")).toHaveText(
		"Invitation accepted. You now have access.",
	);
	await actAs(page, "Olivia Owner");
	await expect(members(page).getByRole("rowheader", { name: "Nia Newcomer" })).toBeVisible();
});

test("a lost response is unknown, focused, durable, and only retried on request", async ({
	page,
}) => {
	await openAs(page, "Olivia Owner");
	const list = members(page);
	await loseNextResponse(page);
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	const alert = alertOf(list);
	await expect(alert).toContainText("We could not confirm whether the change was applied");
	await expect(alert).toBeFocused();
	const intents = list.locator("[data-rolebook-intents]");
	await expect(intents).toContainText("Change role — outcome unknown");
	const sent = await executes(page);
	await page.waitForTimeout(500);
	expect(await executes(page)).toBe(sent);

	const records = await intentRecords(page);
	expect(Object.keys(records)).toHaveLength(1);
	const record = JSON.parse(Object.values(records)[0] as string) as Record<string, unknown>;
	expect(Object.keys(record).sort()).toEqual([
		"attempts",
		"createdAt",
		"key",
		"kind",
		"resource",
		"retentionMs",
		"sentAt",
		"status",
		"updatedAt",
		"v",
	]);
	expect(JSON.stringify(records)).not.toMatch(/vik|editor|roadmap|acme|olivia/);

	await intents.getByRole("button", { name: "Retry Change role" }).click();
	await expect(status(list)).toHaveText("This change had already been applied.");
	await expect(intents).toHaveCount(0);
	expect(await executes(page)).toBe(sent + 1);
	expect(await intentRecords(page)).toEqual({});
});

test("recovery after reload: blocked resubmit, same-key retry, and a lost invitation token", async ({
	page,
}) => {
	await openAs(page, "Olivia Owner");
	// Inside the server's 30-day invitation lifetime, and identical on both submissions.
	const expiry = await page.evaluate(() => {
		const date = new Date(Date.now() + 3 * 86_400_000);
		const pad = (value: number) => String(value).padStart(2, "0");
		return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T12:00`;
	});
	const invite = page.locator("section[data-rolebook-invite]");
	const fill = async () => {
		await invite.getByLabel("Email address").fill("nia@acme.test");
		await invite.getByLabel("Invitation expires").fill(expiry);
	};
	await loseNextResponse(page);
	await fill();
	await invite.getByRole("button", { name: "Send invitation" }).click();
	await expect(alertOf(invite)).toContainText("could not confirm");

	await page.reload();
	await expect(page.locator("output[data-demo-session]")).toBeAttached();
	const intents = invite.locator("[data-rolebook-intents]");
	await expect(intents).toContainText("Invitation — outcome unknown");
	await intents.getByRole("button", { name: "Retry Invitation" }).click();
	await expect(alertOf(invite)).toContainText("The original change is not available to retry");

	const before = await executes(page);
	await fill();
	await invite.getByRole("button", { name: "Send invitation" }).click();
	await expect(alertOf(invite)).toContainText("An identical change is still unconfirmed");
	expect(await executes(page)).toBe(before);

	await intents.getByRole("button", { name: "Retry Invitation" }).click();
	await expect(alertOf(invite)).toContainText("its link was only available to the first response");
	await expect(alertOf(invite)).toBeFocused();
	expect(await executes(page)).toBe(before + 1);

	const list = members(page);
	await list.getByRole("button", { name: "Revoke invitation to nia@acme.test" }).click();
	await expect(status(list)).toHaveText("Done.");
	await expect(list.getByText("Invitation to nia@acme.test")).toHaveCount(0);
});

test("abandoning keeps blocking until an acknowledged release", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	const list = members(page);
	await loseNextResponse(page);
	await list.getByLabel("Role for Vik Viewer").selectOption("manager");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(alertOf(list)).toContainText("could not confirm");

	const intents = list.locator("[data-rolebook-intents]");
	await intents.getByRole("button", { name: "Stop waiting for Change role" }).click();
	const dialog = page.getByRole("dialog", { name: "Stop waiting for this change?" });
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Enter");
	await expect(status(list)).toContainText("Stopped waiting");
	await expect(intents).toContainText("stopped waiting, unresolved");

	page.once("dialog", (prompt) => void prompt.dismiss());
	await intents.getByRole("button", { name: "Allow sending Change role again" }).click();
	await expect(alertOf(list)).toHaveText("Sending this change again was not acknowledged.");
	await expect(intents).toContainText("stopped waiting, unresolved");

	page.once("dialog", (prompt) => void prompt.accept());
	await intents.getByRole("button", { name: "Allow sending Change role again" }).click();
	await expect(status(list)).toHaveText("Released. The same change can be sent again.");
	await expect(intents).toHaveCount(0);
});

test("identity and tenant switches change hints, controls and visible intents", async ({
	page,
}) => {
	await openAs(page, "Olivia Owner");
	await loseNextResponse(page);
	const list = members(page);
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(list.locator("[data-rolebook-intents]")).toBeVisible();

	await actAs(page, "Mateo Manager");
	await expect(hint(page, "members")).toHaveText("allowed");
	await expect(hint(page, "ownership")).toHaveText("not_allowed");
	await expect(page.locator("section[data-rolebook-transfer]")).toHaveCount(0);
	await expect(list.locator("[data-rolebook-intents]")).toHaveCount(0);
	// The hint allows managing members, but the delegation ceiling still refuses: changing Eden
	// needs covering her current editor role, whose project:update Mateo does not hold.
	await list.getByLabel("Role for Eden Editor").selectOption("viewer");
	await list.getByRole("button", { name: "Save changes for Eden Editor" }).click();
	await expect(alertOf(list)).toHaveText("You are not allowed to do that.");
	await expect(alertOf(list)).toBeFocused();

	await actAs(page, "Eden Editor");
	await expect(hint(page, "status")).toHaveText("denied");
	await expect(list).toContainText(
		"This resource was not found, or you cannot view who has access.",
	);
	await expect(page.locator("section[data-rolebook-invite]")).toHaveCount(0);

	await actAs(page, "Gina Globex");
	await expect(page.getByRole("heading", { name: "Project “launch” in Globex" })).toBeVisible();
	await expect(list).toContainText("No members besides the owner.");

	await actAs(page, "Olivia (Globex account)");
	await expect(hint(page, "status")).toHaveText("denied");

	await actAs(page, "Olivia Owner");
	await expect(list.locator("[data-rolebook-intents]")).toContainText(
		"Change role — outcome unknown",
	);
});

test("ownership transfer with the directory and the keyboard", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	const transfer = page.locator("section[data-rolebook-transfer]");
	await transfer.getByLabel("Search for the new owner").fill("mateo");
	await page.keyboard.press("Enter");
	const choice = transfer.getByLabel("Mateo Manager — mateo@acme.test");
	await choice.focus();
	await page.keyboard.press("Space");
	await expect(choice).toBeChecked();
	await transfer.getByLabel("Your role after the transfer").selectOption("manager");
	await transfer.getByRole("button", { name: "Transfer ownership" }).click();
	const dialog = page.getByRole("dialog", { name: "Transfer ownership to Mateo Manager?" });
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Enter");
	await expect(status(transfer)).toHaveText("Ownership transferred.");
	await expect(hint(page, "ownership")).toHaveText("not_allowed");
	await expect(transfer.getByRole("button", { name: "Transfer ownership" })).toHaveCount(0);
	await expect(members(page).getByRole("row", { name: /Mateo Manager\s+Owner/ })).toBeVisible();
});

test("without Web Locks nothing is sent: no in-memory fallback", async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(Navigator.prototype, "locks", {
			configurable: true,
			get: () => undefined,
		});
	});
	await openAs(page, "Olivia Owner");
	const list = members(page);
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(alertOf(list)).toHaveText(
		"Changes are unavailable: this browser cannot coordinate them between tabs.",
	);
	await expect(alertOf(list)).toBeFocused();
	expect(await executes(page)).toBe(0);
	expect(await intentRecords(page)).toEqual({});
});
