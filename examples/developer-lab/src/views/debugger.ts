import { documentNames, personName } from "../fixture";
import { html, json, type Markup } from "../html";
import type { LabState } from "../lab";
import { checks } from "../policy";
import {
	activeGrants,
	badge,
	button,
	deciderOf,
	documentSelect,
	intro,
	more,
	personSelect,
	row,
	select,
} from "./parts";

export function debuggerView(state: LabState): Markup {
	const { scenario, check } = state;
	const { person, document } = scenario.selection;
	const decision = scenario.explain(person, document, check);
	const kind = decision.allowed ? "yes" : "no";
	return html`${intro("Permission debugger", "Check one action against the current grants and read the rules that Core evaluated.")}
	<div class="form">
		${personSelect(state)}
		${documentSelect(state)}
		${select("check", "Action", checks, check.id)}
	</div>
	<div class="stack">
		<div class="explain ${kind}">
			<div class="between">
				<h2>${decision.allowed ? "Allowed" : "Denied"}: ${check.label}</h2>
				<span class="value" data-code>${decision.code}</span>
			</div>
			<p>${decision.reason}</p>
		</div>
		<div class="grid">
			<section aria-labelledby="inputs-title">
				<h2 id="inputs-title">Inputs</h2>
				<ul class="rows">
					${row(html`<span class="note">Subject</span><strong>${personName(person)}</strong>`)}
					${row(html`<span class="note">Resource</span><strong>${documentNames[document]}</strong>`)}
					${row(html`<span class="note">Action</span><code>${check.permission}</code>`)}
					${row(html`<span class="note">Field</span><strong>${check.field ?? "None"}</strong>`)}
					${row(html`<span class="note">Active grants</span>${activeGrants(state)}`)}
				</ul>
				${button("open", "review", "Review grants", { kind: "link" })}
			</section>
			<section aria-labelledby="trace-title">
				<h2 id="trace-title">Rule trace</h2>
				${
					decision.trace.length === 0
						? html`<p>No rule applies to this caller.</p>`
						: html`<ol class="rows" data-trace>${decision.trace.map((entry) =>
								row(
									html`<strong>${entry.role}</strong> · ${entry.effect}${entry.via !== undefined && ` · ${entry.via.id} team`}<p class="note">${entry.reason}</p>`,
									entry.outcome === "matched"
										? badge("Matched", entry.effect === "allow" ? "yes" : "no")
										: badge("Skipped"),
								),
							)}</ol>`
				}
				<p class="note">Decided by: <span data-decider>${deciderOf(decision)}</span></p>
				${decision.matched !== undefined && button("locate", `${decision.matched.role}/${check.id}`, `Show ${decision.matched.role} in the graph`, { kind: "link" })}
			</section>
		</div>
		${more("Full explanation", html`<pre>${json(decision)}</pre>`)}
	</div>`;
}
