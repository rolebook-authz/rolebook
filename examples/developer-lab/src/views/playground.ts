import { personName } from "../fixture";
import { effectOf } from "../graph";
import { html, json, type Markup } from "../html";
import type { LabState } from "../lab";
import { checkById, documentFields } from "../policy";
import { MAX_TITLE, type Outcome } from "../scenario";
import { adapters } from "../tools";
import {
	activeGrants,
	badge,
	button,
	documentSelect,
	intro,
	more,
	personSelect,
	row,
	select,
} from "./parts";

const returnedFields = (outcome: Outcome | undefined): readonly string[] | undefined =>
	outcome?.type === "read" && typeof outcome.output === "object" && outcome.output !== null
		? Object.keys(outcome.output)
		: undefined;

/** The headline, its explanation and its colour. */
function summary({ scenario, outcome }: LabState): readonly [string, string, "yes" | "no" | ""] {
	if (scenario.proposal && (outcome === undefined || outcome.type === "proposed"))
		return [
			"Ready for review",
			`Rename to “${scenario.proposal.call.input.title}”. Revoke access first to see the call refused.`,
			"",
		];
	switch (outcome?.type) {
		case "read": {
			const removed = documentFields.filter((field) => !returnedFields(outcome)?.includes(field));
			return removed.length === 0
				? ["Every field returned", "This caller can read the whole document.", "yes"]
				: [
						`Removed: ${removed.join(", ")}`,
						"The guard checked each field and left out the ones this caller cannot read.",
						"yes",
					];
		}
		case "renamed":
			return ["Rename saved", "Access was still active when the tool wrote the title.", "yes"];
		case "refused":
			return outcome.handler === "not started"
				? ["Access denied", "The guard refused the call. The document is unchanged.", "no"]
				: ["Access ended", "The tool checked again and did not write.", "no"];
		case "failed":
			return ["Call failed", "The document is unchanged.", "no"];
		case "invalid":
			return ["Enter a title", `Use 1 to ${MAX_TITLE} characters.`, "no"];
		case "stale":
			return ["Call stopped", "Something changed while it ran. Start it again.", "no"];
		default:
			return ["Ready to run", "Read the document to see what the model would get.", ""];
	}
}

function response({ scenario, outcome }: LabState): string {
	if (outcome?.type === "read" || outcome?.type === "renamed") return json(outcome.output);
	if (outcome?.type === "refused" || outcome?.type === "failed") return outcome.message;
	return scenario.proposal ? "The tool has not run." : "No call yet.";
}

function review(state: LabState): Markup | false {
	const { proposal, selection } = state.scenario;
	if (!proposal) return false;
	const vercel = selection.adapter === "vercel";
	return html`<section class="box stack" aria-labelledby="review-title">
		<div>
			<h3 id="review-title">${vercel ? "AI SDK confirmation" : "Application review"}</h3>
			<p class="note">${
				vercel
					? "The guard asked for a person’s confirmation. When you confirm, the lab adds the matching approval to the message history."
					: "This guard has no confirmation prompt. The lab holds the call itself, as your application would."
			}</p>
		</div>
		<pre>${json(proposal.call.input)}</pre>
		<div class="actions">
			${button("confirm", proposal.call.toolCallId, vercel ? "Confirm and run" : "Approve and run", { kind: "primary" })}
			${button("cancel", "", "Cancel")}
		</div>
	</section>`;
}

function controls(state: LabState): Markup {
	const { scenario, draft } = state;
	const { person, document } = scenario.selection;
	if (scenario.proposal) {
		const canRevoke = scenario
			.grantsOf(person, document)
			.some(
				(grant) =>
					scenario.isActive(grant) && effectOf(grant.role, checkById("rename")) === "allow",
			);
		return html`<div class="actions">${
			canRevoke
				? button("revoke-rename", "", "Revoke rename access", { kind: "danger" })
				: badge("Rename access revoked", "no")
		}</div>`;
	}
	return html`<div class="actions">${button("read", "", "Read document", { kind: "primary" })}</div>
		<label class="field">New title
			<input type="text" data-input="draft" data-key="draft" maxlength="${MAX_TITLE}" autocomplete="off" value="${draft}">
		</label>
		<div class="actions">${button("propose", "", "Propose rename")}</div>`;
}

export function playground(state: LabState): Markup {
	const { scenario, activity } = state;
	const { person, document, adapter } = scenario.selection;
	const source = scenario.documents[document];
	const returned = returnedFields(state.outcome);
	const [title, reason, kind] = summary(state);
	return html`${intro("AI authorization playground", "See what a guarded tool returns. Then propose a rename and revoke access before it runs.")}
	<div class="form">
		${select(
			"adapter",
			"Adapter",
			adapters.map(({ id, name }) => ({ id, label: name })),
			adapter,
		)}
		${personSelect(state)}
		${documentSelect(state)}
	</div>
	<div class="grid">
		<section class="stack" aria-labelledby="source-title">
			<div class="sheet">
				<h2 class="eyebrow" id="source-title">Source document</h2>
				<p class="note">Only you see all of it. The model gets the response.</p>
				<ul class="rows">${documentFields.map((field) =>
					row(
						html`<span class="note">${field}</span><strong class="value" data-field="${field}">${source[field]}</strong>`,
						returned &&
							badge(
								returned.includes(field) ? "Returned" : "Removed",
								returned.includes(field) ? "yes" : "no",
							),
					),
				)}</ul>
			</div>
			<div><h3>Access of ${personName(person)}</h3>${activeGrants(state)}</div>
			${controls(state)}
		</section>
		<section class="stack" aria-labelledby="result-title">
			<div class="explain ${kind}">
				<h2 id="result-title" data-result tabindex="-1">${title}</h2>
				<p>${reason}</p>
			</div>
			${review(state)}
			<div class="between">
				<h3>What the model gets</h3>
				<code>${adapters.find(({ id }) => id === adapter)?.guard}</code>
			</div>
			<pre class="out" data-output>${response(state)}</pre>
			<div class="between">
				<h3>Activity</h3>
				${button(
					"inspect",
					`${person}/${document}/${scenario.proposal || state.outcome?.type === "refused" ? "rename" : "read-budget"}`,
					"Inspect the decision",
					{ kind: "link" },
				)}
			</div>
			${
				activity.length === 0
					? html`<p class="note">Your calls appear here.</p>`
					: html`<ol class="events">${activity.map((event) => html`<li><strong>${event.title}</strong><p class="note">${event.detail}</p></li>`)}</ol>`
			}
		</section>
	</div>
	${more(
		"What runs here, and what does not",
		html`<div class="stack">
			<p>The real guards of <code>@rolebook/vercel-ai-sdk</code>, <code>@rolebook/tanstack-ai</code> and <code>@rolebook/mcp</code> process calls that this page writes. No model, SDK runtime, chat middleware or MCP transport runs, so the page does not show how those behave.</p>
			<p>The review step is a demo control and gives no authority. The guard loads the current grants for every call, and the rename checks them again right before it writes.</p>
			<p>On your server, take the user from a verified session, keep proposals in your database, and check access in the same transaction as the write.</p>
		</div>`,
	)}`;
}
