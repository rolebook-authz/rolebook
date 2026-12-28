import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildPage } from "../scripts/build";

const page = await buildPage();

test("the page is one file that loads nothing", () => {
	expect(page).toContain("default-src 'none'");
	expect(page).not.toMatch(/\{\{\w+\}\}/);
	expect(page).not.toMatch(/<(?:link|img|iframe|script)[^>]*\s(?:src|href)=/i);
	expect(page).not.toMatch(/@import|url\((?!#)/i);
	// The policy blocks inline styles and handlers, so the page must not have any.
	expect(page.split('<script type="application/json"')[0]).not.toMatch(/\s(?:style|on\w+)="/);
});

test("the browser runs exactly the script and styles that were built", () => {
	const hashOf = (element: RegExp) => {
		const text = element.exec(page)?.[1] ?? "";
		expect(text.length).toBeGreaterThan(1000);
		return `sha256-${createHash("sha256").update(text).digest("base64")}`;
	};
	const policy = /Content-Security-Policy"\s+content="([^"]+)"/.exec(page)?.[1];
	expect(policy).toContain(`script-src '${hashOf(/<script type="module">(.*?)<\/script>/s)}'`);
	expect(policy).toContain(`style-src '${hashOf(/<style>(.*?)<\/style>/s)}'`);
});

test("the page has no local path and carries its licence", () => {
	expect(page).not.toContain(process.cwd());
	expect(page).not.toMatch(/\/(?:Users|home)\//);
	expect(page).toContain("Apache License");
	expect(page).toContain("trademark of Amakinto");
});

test("the same source builds the same page", async () => {
	expect((await buildPage()) === page).toBe(true);
});
