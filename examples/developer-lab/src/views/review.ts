import { type Grant, people, sourceOf } from "../fixture";
import { html, type Markup } from "../html";
import type { LabState } from "../lab";
import { checks } from "../policy";
import { STEP_MINUTES } from "../scenario";
import { badge, button, deciderOf, documentSelect, intro } from "./parts";

function statusOf({ scenario }: LabState, grant: Grant): string {
	if (scenario.isExpired(grant)) return "Expired";
	if (scenario.isRevoked(grant)) return "Revoked";
	return grant.expiresAt === undefined
		? "No expiry"
		: `Expires in ${grant.expiresAt - scenario.minutes} min`;
}

export function reviewView(state: LabState): Markup {
	const { scenario } = state;
	const { document } = scenario.selection;
	return html`${intro("Access review", "Revoke single grants or move the clock. Select an action to see which grant still decides it.")}
	<div class="between toolbar">
		<div class="form single">${documentSelect(state)}</div>
		<div class="flex">
			${badge(`Clock: ${scenario.minutes} min`)}
			${button("advance", "", `Move ${STEP_MINUTES} minutes`)}
		</div>
	</div>
	${people.map(({ id, name }) => {
		const held = scenario.grantsOf(id, document);
		return html`<section class="box person" aria-labelledby="person-${id}">
			<h2 id="person-${id}">${name}</h2>
			<div class="chips">${checks.map((check) => {
				const decision = scenario.explain(id, document, check);
				return button(
					"inspect",
					`${id}/${document}/${check.id}`,
					`${decision.allowed ? "✓" : "×"} ${check.label}`,
					{
						kind: decision.allowed ? "yes" : "no",
						name: `${name}, ${check.label}: ${decision.allowed ? "allowed" : "denied"}. ${deciderOf(decision)}`,
					},
				);
			})}</div>
			${
				held.length === 0
					? html`<p class="note">No grant on this document.</p>`
					: html`<ul class="rows">${held.map((grant) => {
							const source = sourceOf(grant);
							const revoked = scenario.isRevoked(grant);
							const verb = revoked ? "Restore" : "Revoke";
							return html`<li class="row" data-grant="${grant.id}">
								<div><strong>${grant.role}</strong><p class="note">${source} · ${statusOf(state, grant)}</p></div>
								${!scenario.isExpired(grant) && html`<button type="button" class="${revoked ? "" : "danger"}" data-do="${verb.toLowerCase()}" data-value="${grant.id}" data-key="grant:${id}:${grant.id}" aria-label="${verb} ${grant.role} of ${grant.holder.type === "user" ? name : `the ${source}, seen from ${name}`}">${verb}</button>`}
							</li>`;
						})}</ul>`
			}
		</section>`;
	})}
	<p class="note">These are sample grants in this page, not the access of a real application. A team grant counts for every member. The lab leaves out revoked and expired grants, and Core checks the rest together: a deny in one role overrides an allow in another.</p>`;
}
