import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildPage, inline } from "../scripts/build";
import { readText } from "../scripts/text";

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

test("a checkout with other line endings builds the same page", async () => {
	for (const ending of ["\n", "\r\n", "\r"]) {
		const read: typeof readText = async (path) =>
			(await readText(path)).replace(/\r\n|\r|\n/g, ending);
		expect((await buildPage(read)) === page).toBe(true);
	}
});

test("a script or style is hashed with the line endings that a browser sees", () => {
	for (const name of ["script", "style"] as const) {
		const unix = inline(name, "a\nb\n");
		expect(inline(name, "a\r\nb\r\n")).toEqual(unix);
		expect(inline(name, "a\rb\r")).toEqual(unix);
		expect(unix.element).toBe(`<${name}>a\nb\n</${name}>`);
		expect(() => inline(name, `</${name}>`)).toThrow("cannot be put inside a page");
	}
	expect(() => inline("script", "<!--")).toThrow("cannot be put inside a page");
});
