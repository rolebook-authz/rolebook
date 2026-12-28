import { personName } from "../fixture";
import { html, json, type Markup } from "../html";
import { describe, type LabState } from "../lab";
import { type Check, checkById, documentFields } from "../policy";
import { MAX_TITLE, type Outcome, type Refusal } from "../scenario";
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

const REFUSED_BY: Readonly<Record<Refusal["by"], string>> = {
	application: "The application checked access before it asked for a review, and made no call.",
	guard: "The guard refused the call, so the tool did not run.",
	tool: "The guard allowed the call. The tool checked again right before the write and stopped.",
};

/** The headline, its explanation and its colour. */
function summary({
	scenario,
	outcome,
	busy,
}: LabState): readonly [string, string, "yes" | "no" | ""] {
	if (busy) return ["Checking access", "Waiting for the result.", ""];
	if (scenario.proposal && (outcome === undefined || outcome.type === "proposed")) {
		const hint = scenario.canRename(scenario.selection)
			? "Revoke access first to see the call refused."
			: "Access has ended. Run the call to see it refused.";
		return ["Ready for review", `Rename to “${scenario.proposal.call.input.title}”. ${hint}`, ""];
	}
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
			return [
				outcome.accessEnded ? "Access ended" : "Access denied",
				`${REFUSED_BY[outcome.by]} The document is unchanged.`,
				"no",
			];
		case "failed":
			return ["Call failed", `${describe(outcome)}.`, "no"];
		case "invalid":
			return ["Enter a title", `Use 1 to ${MAX_TITLE} characters.`, "no"];
		case "stale":
			return ["Call stopped", "Something changed while it ran. Start it again.", "no"];
		default:
			return ["Ready to run", "Read the document to see what the model would get.", ""];
	}
}

function response({ scenario, outcome, busy }: LabState): string {
	if (busy) return "Waiting for the result.";
	if (outcome?.type === "read" || outcome?.type === "renamed") return json(outcome.output);
	if (outcome?.type === "refused")
		return outcome.message ?? "Nothing. The application made no call.";
	if (outcome?.type === "failed") return outcome.message;
	if (outcome?.type === "stale") return "No result. The call is no longer current.";
	return scenario.proposal ? "The tool has not run." : "No call yet.";
}

/** The check that decided what is on screen. Before a decision there is nothing to inspect. */
function decided({ scenario, outcome, busy }: LabState): Check | undefined {
	if (busy) return undefined;
	if (scenario.proposal) return checkById("rename");
	switch (outcome?.type) {
		case "read": {
			// A read has one decision for each field. A removed field needs the explanation most.
			const returned = returnedFields(outcome) ?? [];
			const field = documentFields.find((name) => !returned.includes(name)) ?? documentFields[0];
			return checkById(`read-${field}`);
		}
		case "renamed":
			// Access can end after the write but before the guard replies.
			return scenario.canRename(scenario.selection) ? checkById("rename") : undefined;
		case "refused":
			return checkById(outcome.operation === "read" ? `read-${documentFields[0]}` : "rename");
		default:
			return undefined;
	}
}

function review(state: LabState): Markup | false {
	const { proposal, selection } = state.scenario;
	if (!proposal || state.busy) return false;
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
	if (scenario.proposal && !state.busy) {
		return html`<div class="actions">${
			scenario.canRename(scenario.selection)
				? button("revoke-rename", "", "Revoke rename access", { kind: "danger" })
				: badge("Rename access ended", "no")
		}</div>`;
	}
	return html`<div class="actions">${button("read", "", "Read document", { kind: "primary" })}</div>
		<label class="field">New title
			<input type="text" data-input="draft" data-key="draft" maxlength="${MAX_TITLE}" autocomplete="off" value="${draft}">
		</label>
		<div class="actions">${button("propose", "", "Propose rename")}</div>`;
}

function fieldResult({ scenario }: LabState, field: string, returned: boolean): Markup {
	const { person, document } = scenario.selection;
	const result = returned ? "Returned" : "Removed";
	return html`<div class="flex">${badge(result, returned ? "yes" : "no")}${button(
		"inspect",
		`${person}/${document}/read-${field}`,
		"Why?",
		{ kind: "link", name: `Why? ${result}: ${field}` },
	)}</div>`;
}

export function playground(state: LabState): Markup {
	const { scenario, activity } = state;
	const { person, document, adapter } = scenario.selection;
	const source = scenario.documents[document];
	const returned = returnedFields(state.outcome);
	const [title, reason, kind] = summary(state);
	const inspected = decided(state);
	const guard = adapters.find(({ id }) => id === adapter)?.guard;
	const noResult = state.busy || state.outcome?.type === "stale";
	const byApplication = state.outcome?.type === "refused" && state.outcome.by === "application";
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
						returned && fieldResult(state, field, returned.includes(field)),
					),
				)}</ul>
			</div>
			<div><h3>Access of ${personName(person)}</h3>${activeGrants(state)}</div>
			${controls(state)}
		</section>
		<section class="stack" aria-labelledby="result-title">
			<div class="explain ${kind}">
				<h2 id="result-title" data-result data-key="result" tabindex="-1">${title}</h2>
				<p>${reason}</p>
			</div>
			${review(state)}
			<div class="between">
				<h3>What the model gets</h3>
				${!noResult && html`<code>${byApplication ? "No call" : guard}</code>`}
			</div>
			<pre class="out" data-output>${response(state)}</pre>
			<div class="between">
				<h3>Activity</h3>
				${
					inspected &&
					button(
						"inspect",
						`${person}/${document}/${inspected.id}`,
						`Inspect the decision: ${inspected.label}`,
						{ kind: "link" },
					)
				}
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
			<p>The review step is a demo control and gives no authority. For TanStack AI and MCP, the page checks access before it asks for a review, as an application could. The guard loads the current grants for every call, and the rename checks them again right before it writes.</p>
			<p>On your server, take the user from a verified session, keep proposals in your database, and check access in the same transaction as the write.</p>
		</div>`,
	)}`;
}
