// axe-core accessibility gate for the shipped sharing components, run against the same demo and
// real Sharing HTTP handler as the other browser flows. Every scan uses axe's default rule set
// (WCAG 2.x A/AA plus best practices) over the whole page, and fails on any violation. There are
// no rule exclusions: a violation is fixed, not suppressed. `incomplete` results (needs review)
// are reported in the test output and never counted as passes.
import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";

type AxeResults = Awaited<ReturnType<AxeBuilder["analyze"]>>;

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

function section(page: Page, name: "members" | "invite" | "transfer" | "audit"): Locator {
	return page.locator(`section[data-rolebook-${name}]`);
}

function status(container: Locator): Locator {
	return container.locator("output[data-rolebook-status]").first();
}

function alertOf(container: Locator): Locator {
	return container.locator("[role=alert][data-rolebook-alert]").first();
}

/** Rule ids axe reported as passing or failing, i.e. rules that actually matched something. */
function evaluated(results: AxeResults): Set<string> {
	return new Set([...results.passes, ...results.violations].map((rule) => rule.id));
}

/** One line per violating node: rule, impact, selector and axe's failure summary. No HTML. */
function describeViolations(results: AxeResults): string[] {
	return results.violations.flatMap((rule) =>
		rule.nodes.map(
			(node) =>
				`${rule.id} (${rule.impact ?? "unknown"}) at ${node.target.join(" ")}: ${
					node.failureSummary?.replace(/\s+/g, " ") ?? rule.help
				}`,
		),
	);
}

/**
 * Scans the whole page and fails on any violation. `expectRules` names rules that must have been
 * evaluated against this state, so a scan that silently missed the kit cannot pass vacuously.
 */
async function expectNoViolations(
	page: Page,
	state: string,
	expectRules: readonly string[],
): Promise<AxeResults> {
	const results = await new AxeBuilder({ page }).analyze();
	// Needs-review items: rule, selector and axe's reason id (e.g. a background it could not read).
	const incomplete = results.incomplete.flatMap((rule) =>
		rule.nodes.map(
			(node) =>
				`${rule.id} at ${node.target.join(" ")}: ${[...node.any, ...node.all]
					.map((check) => check.data?.messageKey ?? check.id)
					.join("/")}`,
		),
	);
	console.log(
		`axe ${results.testEngine.version} · ${state}: violations=${results.violations.length} ` +
			`passes=${results.passes.length} incomplete=${results.incomplete.length}` +
			`${incomplete.length ? ` [${incomplete.join(", ")}]` : ""} ` +
			`inapplicable=${results.inapplicable.length}`,
	);
	expect(describeViolations(results), `axe violations in state "${state}"`).toEqual([]);
	expect(results.passes.length).toBeGreaterThan(0);
	const ran = evaluated(results);
	expect(expectRules.filter((rule) => !ran.has(rule))).toEqual([]);
	return results;
}

const FORM_RULES = ["button-name", "label", "select-name", "aria-allowed-attr", "color-contrast"];

test("axe: owner view with members, invitations, ownership transfer, audit and hints", async ({
	page,
}) => {
	await openAs(page, "Olivia Owner");
	for (const name of ["members", "invite", "transfer", "audit"] as const)
		await expect(section(page, name)).toBeVisible();
	await expect(section(page, "members").locator("caption")).toHaveText(
		"Owner and members of Project roadmap",
	);
	await expect(section(page, "audit").locator("li").first()).toBeVisible();
	await expectNoViolations(page, "owner view", [...FORM_RULES, "th-has-data-cells", "list"]);
});

test("axe: confirmation dialog open over the members table", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	await section(page, "members").getByRole("button", { name: "Remove Vik Viewer" }).click();
	const dialog = page.getByRole("dialog", { name: "Remove Vik Viewer?" });
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await expectNoViolations(page, "remove dialog", ["button-name"]);
});

test("axe: pending invitation, one-time link button, then the link handed off", async ({
	page,
	context,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await openAs(page, "Olivia Owner");
	const invite = section(page, "invite");
	await invite.getByLabel("Email address").fill("nia@acme.test");
	await invite.getByLabel("Role").selectOption("viewer");
	await invite.getByRole("button", { name: "Send invitation" }).click();
	await expect(status(invite)).toHaveText("Invitation created.");
	await expect(invite.getByRole("button", { name: "Copy invitation link" })).toBeVisible();
	await expect(
		section(page, "members").getByRole("button", { name: "Revoke invitation to nia@acme.test" }),
	).toBeVisible();
	await expectNoViolations(page, "invitation created", FORM_RULES);

	await invite.getByRole("button", { name: "Copy invitation link" }).click();
	await expect(status(invite)).toHaveText("Invitation link copied. It cannot be shown again.");
	const link = await page.evaluate(() => navigator.clipboard.readText());

	await page.goto(link);
	await actAs(page, "Nia Newcomer");
	await expect(page.getByRole("button", { name: "Accept invitation" })).toBeVisible();
	await expectNoViolations(page, "invitation acceptance", ["button-name"]);
});

test("axe: unknown outcome alert and the durable intent panel", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	const list = section(page, "members");
	await page.getByRole("button", { name: "Lose the response to the next change" }).click();
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(alertOf(list)).toContainText("We could not confirm whether the change was applied");
	await expect(alertOf(list)).toBeFocused();
	const intents = list.locator("[data-rolebook-intents]");
	await expect(intents.getByRole("button", { name: "Retry Change role" })).toBeVisible();
	await expectNoViolations(page, "unknown outcome", FORM_RULES);

	await intents.getByRole("button", { name: "Stop waiting for Change role" }).click();
	await expect(
		page.getByRole("dialog", { name: "Stop waiting for this change?" }).getByRole("button", {
			name: "Cancel",
		}),
	).toBeFocused();
	await expectNoViolations(page, "stop-waiting dialog", ["button-name"]);
});

test("axe: paged audit after older activity is loaded", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	const list = section(page, "members");
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(status(list)).toHaveText("Done.");
	await list.getByLabel("Remove access end for Eden Editor").check();
	await list.getByRole("button", { name: "Save changes for Eden Editor" }).click();
	await expect(status(list)).toHaveText("Done.");
	await list.getByLabel("Role for Mateo Manager").selectOption("viewer");
	await list.getByRole("button", { name: "Save changes for Mateo Manager" }).click();
	await expect(status(list)).toHaveText("Done.");
	await list.getByRole("button", { name: "Remove Mateo Manager" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Remove Mateo Manager" }).click();
	await expect(status(list)).toHaveText("Done.");

	const audit = section(page, "audit");
	await audit.getByRole("button", { name: "Load older activity" }).click();
	await expect(audit.locator("li")).toHaveCount(5);
	await expect(audit.locator("li").nth(3)).toBeFocused();
	await expectNoViolations(page, "paged audit", ["list", "listitem", "button-name"]);
});

test("axe: ownership transfer directory choice and its confirmation", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	const transfer = section(page, "transfer");
	await transfer.getByLabel("Search for the new owner").fill("mateo");
	await page.keyboard.press("Enter");
	const choice = transfer.getByLabel("Mateo Manager — mateo@acme.test");
	await choice.check();
	await transfer.getByLabel("Your role after the transfer").selectOption("manager");
	await expectNoViolations(page, "transfer choice", FORM_RULES);

	await transfer.getByRole("button", { name: "Transfer ownership" }).click();
	await expect(
		page
			.getByRole("dialog", { name: "Transfer ownership to Mateo Manager?" })
			.getByRole("button", { name: "Cancel" }),
	).toBeFocused();
	await expectNoViolations(page, "transfer dialog", ["button-name"]);
});

test("axe: refused change, denied view and an empty tenant", async ({ page }) => {
	await openAs(page, "Mateo Manager");
	const list = section(page, "members");
	await list.getByLabel("Role for Eden Editor").selectOption("viewer");
	await list.getByRole("button", { name: "Save changes for Eden Editor" }).click();
	await expect(alertOf(list)).toHaveText("You are not allowed to do that.");
	await expectNoViolations(page, "manager refused", FORM_RULES);

	await actAs(page, "Eden Editor");
	await expect(list).toContainText(
		"This resource was not found, or you cannot view who has access.",
	);
	await expectNoViolations(page, "denied", ["select-name"]);

	await actAs(page, "Gina Globex");
	await expect(list).toContainText("No members besides the owner.");
	await expectNoViolations(page, "other tenant", FORM_RULES);
});

test("axe: inherited access table and unavailable role labels", async ({ page }) => {
	// The demo tenant is flat, so its real handler returns no inherited rows. Augment that
	// one real response in transport with inherited rows and unavailable flags (the same
	// closed wire shape a hierarchy tenant's handler returns), so the shipped components
	// render them in a real browser and axe scans the result.
	await page.route("**/v1/sharing.describeAccessDetails", async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as {
			ok?: unknown;
			access?: {
				direct?: { members?: Record<string, unknown>[] };
				inherited?: unknown[];
			};
		};
		if (body.ok === true && body.access?.direct?.members) {
			const first = body.access.direct.members[0];
			if (first) first.roleUnavailable = true;
			body.access.inherited = [
				{
					from: { type: "folder", id: "folder_1" },
					depth: 1,
					subject: { type: "user", id: "eden" },
					role: "editor",
				},
				{
					from: { type: "folder", id: "folder_2" },
					depth: 2,
					subject: { type: "user", id: "eden" },
					role: "legacy",
					roleUnavailable: true,
				},
			];
		}
		await route.fulfill({ response, json: body });
	});
	await openAs(page, "Olivia Owner");
	const list = section(page, "members");
	// The inherited table is named by its heading, and unavailable roles are labelled
	// on the direct member and the inherited row alike.
	const inheritedTable = list.getByRole("table", { name: "Inherited access" });
	await expect(inheritedTable).toBeVisible();
	await expect(inheritedTable).toContainText("folder:folder_1");
	await expect(list.getByText("(role unavailable)")).toHaveCount(2);
	await expectNoViolations(page, "inherited access", [...FORM_RULES, "th-has-data-cells"]);
});

// The gate is only meaningful if it can fail. Two real defects injected into the members section
// must be reported against that section, so a misconfigured scan cannot pass vacuously.
test("axe: the gate reports violations injected into the kit", async ({ page }) => {
	await openAs(page, "Olivia Owner");
	await section(page, "members").evaluate((element) => {
		const button = document.createElement("button");
		button.type = "button";
		button.setAttribute("data-axe-probe", "");
		element.append(button, Object.assign(document.createElement("input"), { type: "text" }));
	});
	const results = await new AxeBuilder({ page }).analyze();
	const found = new Map(results.violations.map((rule) => [rule.id, rule.nodes]));
	expect([...found.keys()]).toEqual(expect.arrayContaining(["button-name", "label"]));
	const targets = found.get("button-name")?.map((node) => node.target.join(" ")) ?? [];
	expect(targets).toHaveLength(1);
	expect(targets[0]).toContain("data-axe-probe");
});
