import type { DecisionExplanation } from "@rolebook/core";
import { documentIds, documentNames, people, personName, sourceOf } from "../fixture";
import { html, type Markup } from "../html";
import type { LabState } from "../lab";

export const DOCS = "https://rolebook.dev/docs";

/** A button that starts an action. `data-key` finds it again after a redraw, to keep the focus. */
export const button = (
	action: string,
	value: string,
	label: string | Markup,
	{
		kind = "",
		name = "",
		current = false,
	}: { kind?: string; name?: string; current?: boolean } = {},
): Markup =>
	html`<button type="button" class="${kind}" data-do="${action}" data-value="${value}" data-key="${action}:${value}"${name !== "" && html` aria-label="${name}"`}${current && html` aria-current="page"`}>${label}</button>`;

export const select = (
	action: string,
	label: string,
	options: readonly { readonly id: string; readonly label: string }[],
	selected: string,
): Markup =>
	html`<label>${label}<select data-change="${action}" data-key="${action}">${options.map(
		(option) =>
			html`<option value="${option.id}"${option.id === selected && html` selected`}>${option.label}</option>`,
	)}</select></label>`;

export const personSelect = ({ scenario }: LabState): Markup =>
	select(
		"person",
		"Acting for",
		people.map(({ id, name }) => ({ id, label: name })),
		scenario.selection.person,
	);
export const documentSelect = ({ scenario }: LabState): Markup =>
	select(
		"document",
		"Document",
		documentIds.map((id) => ({ id, label: documentNames[id] })),
		scenario.selection.document,
	);

export const badge = (label: string, kind: "yes" | "no" | "" = ""): Markup =>
	html`<span class="badge ${kind}">${label}</span>`;

export const row = (left: Markup, right?: Markup): Markup =>
	html`<li class="row"><div>${left}</div>${right}</li>`;

export const intro = (title: string, body: string): Markup =>
	html`<div class="intro"><h1 tabindex="-1" data-key="heading">${title}</h1><p>${body}</p></div>`;

export const more = (label: string, body: Markup): Markup =>
	html`<details><summary data-key="${label}">${label}</summary>${body}</details>`;

/** The active grants of the selected person on the selected document. */
export function activeGrants({ scenario }: LabState): Markup {
	const { person, document } = scenario.selection;
	const active = scenario.grantsOf(person, document).filter(scenario.isActive);
	return html`<p class="note">${
		active.length === 0
			? `${personName(person)} has no active grant on this document.`
			: active.map((grant) => `${grant.role} (${sourceOf(grant).toLowerCase()})`).join(" and ")
	}</p>`;
}

/** Whose assignment decided: the person's own, or one through a team. */
export const deciderOf = ({ matched }: DecisionExplanation): string =>
	matched === undefined
		? "No rule applies"
		: `${matched.role}${matched.via === undefined ? "" : ` through the ${matched.via.id} team`}`;
