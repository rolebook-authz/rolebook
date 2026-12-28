import { html, type Markup } from "../html";
import type { LabState } from "../lab";
import { managers, planInstall, siteGuides, tasks } from "../packages";
import { badge, button, DOCS, intro, row, select } from "./parts";

const link = (path: string, label: string): Markup =>
	html`<a href="${DOCS}/${path}" target="_blank" rel="noopener noreferrer">${label}</a>`;

export function packagesView({ releases, task, stack, manager }: LabState): Markup {
	const plan = planInstall(releases, stack, manager);
	const fromSource = plan.from === "source";
	return html`${intro("Package picker", "Choose a task to get its packages, peers and imports. The page only shows commands. It never runs them.")}
	<div class="form">
		${select("task", "Task", tasks, task.id)}
		${select("stack", task.choice, task.stacks, stack.id)}
		${!fromSource && select("manager", "Package manager", managers, manager)}
	</div>
	<div class="stack">
		${
			fromSource &&
			html`<div class="explain no">
				<h2>Not everything is on npm yet</h2>
				<ul>${plan.blockers.map(({ specifier, reason }) => html`<li><code>${specifier}</code> ${reason}</li>`)}</ul>
			</div>`
		}
		<section class="stack" aria-labelledby="command-title">
			<div class="between">
				<h2 id="command-title">${fromSource ? "Build it from source" : "Install"}</h2>
				${button("copy", "command", "Copy command", { kind: "link" })}
			</div>
			<pre class="out" id="command">${plan.command}</pre>
			<p class="note">${
				fromSource
					? "This builds the packages in a Rolebook checkout. Published versions of the other packages may not match it."
					: "Rolebook versions come from the release data below. The other versions are lines that these packages support, not always the newest. Check all of them against what your application already has."
			}</p>
		</section>
		<div class="grid">
			<section aria-labelledby="packages-title">
				<h2 id="packages-title">Packages</h2>
				<ul class="rows" data-packages>
					${plan.packages.map(({ name, published }) => row(html`<code>${name}</code>`, badge(published ?? "Source only", published === null ? "no" : "")))}
					${plan.externals.map(({ name, range }) => {
						const documented = plan.packages
							.flatMap(({ externalPeers, optionalPeers }) => [...externalPeers, ...optionalPeers])
							.find((peer) => peer.name === name);
						return row(
							html`<code>${name}</code><p class="note">${documented ? `Peer: ${documented.range}` : "Used in the guide"}</p>`,
							badge(range),
						);
					})}
				</ul>
			</section>
			<section class="stack" aria-labelledby="code-title">
				<div class="between">
					<h2 id="code-title">Starting code</h2>
					${button("copy", "code", "Copy code", { kind: "link" })}
				</div>
				<pre id="code">${stack.code}</pre>
				<p>${link(stack.guide, "Open the guide")} or start from a ${link(siteGuides.starters, "starter app")}.</p>
			</section>
		</div>
		<p class="note">Release data from the Rolebook repository, compared with npm on ${releases.checkedOn}. See ${link(siteGuides.installation, "Installation")} for every package.</p>
	</div>`;
}
