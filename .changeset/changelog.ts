import defaultChangelog from "@changesets/cli/changelog";
import type { ChangelogFunctions } from "@changesets/types";

/**
 * The default generator repeats "Updated dependencies" for each changeset behind a dependency
 * update. Planning reads no commits, so those headings are identical. This one writes it once.
 */
const changelog: ChangelogFunctions = {
	getReleaseLine: defaultChangelog.getReleaseLine,
	getDependencyReleaseLine: (_changesets, dependencies) =>
		dependencies.length === 0
			? ""
			: [
					"- Updated dependencies",
					...new Set(dependencies.map(({ name, newVersion }) => `  - ${name}@${newVersion}`)),
				].join("\n"),
};

export default changelog;
