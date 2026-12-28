/**
 * The workflow under test: check a page, wait for an approval, then rename the page.
 *
 * Workflow records every argument and result of a step in its own storage. So the input names the
 * run credential but does not contain it, and nothing recorded here is used as authority: the write
 * step presents the credential again, and Rolebook decides in the transaction that writes.
 */
import { createHook, FatalError, getStepMetadata, RetryableError } from "workflow";
import type { EditOutcome, PageEdit, StepHost } from "../host.js";

/** The Rolebook side of the steps. Workflow bundles this file, so the process passes it globally. */
function stepHost(): StepHost {
	const host = (globalThis as { rolebookStepHost?: StepHost }).rolebookStepHost;
	if (host === undefined) throw new FatalError("No step host is installed");
	return host;
}

async function checkPage(edit: PageEdit) {
	"use step";
	return stepHost().check(edit);
}

async function renamePage(edit: PageEdit) {
	"use step";
	// The same in every attempt of this step, so every attempt repeats one Rolebook invocation.
	const { stepId, attempt, maxAttempts } = getStepMetadata();
	const outcome = await stepHost().rename(edit, { toolCallId: stepId, attempt });
	if (outcome.code === "UNAVAILABLE" && attempt < maxAttempts)
		throw new RetryableError("The outcome of the edit is not known", { retryAfter: 50 });
	return outcome;
}

// Once a refusal ends the edit, retry recovery alone. Never repeat a refused write to learn its outcome.
async function settleEdit(edit: PageEdit, outcome: EditOutcome) {
	"use step";
	const result = await stepHost().settle(edit, outcome);
	const { attempt, maxAttempts } = getStepMetadata();
	if (result.settled === "unavailable" && attempt < maxAttempts)
		throw new RetryableError("The receipt is not available yet", { retryAfter: 50 });
	return result;
}

export async function renameAfterApproval(edit: PageEdit) {
	"use workflow";
	const checkedBeforePause = await checkPage(edit);
	using approval = createHook<{ readonly approved: boolean }>();
	const { approved } = await approval;
	if (!approved) return { checkedBeforePause, outcome: null };
	const outcome = await renamePage(edit);
	if (outcome.uncertain || outcome.code === "UNAVAILABLE")
		return { checkedBeforePause, outcome: await settleEdit(edit, outcome) };
	return { checkedBeforePause, outcome };
}
