// The developer lab's package picker links to guides. A change to the guides alone does not run the lab's
// own checks, so this one runs with the docs checks. It reads only the picker's list, which has no imports.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { linkedGuides } from "../../examples/developer-lab/src/packages";

const site = join(import.meta.dir, "../../docs/site");

test("every guide that the developer lab links to exists", () => {
	expect(linkedGuides.length).toBeGreaterThan(5);
	expect(
		linkedGuides.filter(
			(page) =>
				!existsSync(join(site, `${page}.mdx`)) && !existsSync(join(site, page, "index.mdx")),
		),
	).toEqual([]);
});
