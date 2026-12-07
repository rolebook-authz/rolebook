import type {
	ClientAccessDescriptionResult,
	ClientAuditHistoryResult,
	HttpInspectionResult,
	WireAccessiblePage,
	WireResourcePermissionsResult,
	WireSharingDecision,
} from "@rolebook/client";
import { CliError } from "./io.js";
import type { Ref } from "./refs.js";

/**
 * Checks that an answer is about what was asked. The client already refuses a body that does not
 * match the wire contract; these checks refuse a well-formed answer for another resource, another
 * subject, or an allow that its own code contradicts, so it is never printed as an answer.
 */
function unexpected(): CliError {
	return new CliError(
		"UNEXPECTED_RESPONSE",
		"The Rolebook server's answer does not match the request, so it was not used",
	);
}

function same(a: Ref, b: Ref): boolean {
	return a.type === b.type && a.id === b.id;
}

export function checkedDecision(decision: WireSharingDecision): WireSharingDecision {
	if (decision.allowed !== (decision.code === "ALLOWED")) throw unexpected();
	return decision;
}

export function checkedPermissions<T extends WireResourcePermissionsResult>(
	result: T,
	resource: Ref,
): T {
	if (!result.ok) return result;
	const { allowed, decisions } = result.permissions as {
		readonly allowed: Readonly<Record<string, boolean>>;
		readonly decisions: Readonly<Record<string, { readonly allowed: boolean }>>;
	};
	if (!same(result.permissions.resource, resource)) throw unexpected();
	const actions = Object.keys(allowed);
	// The summary and the per-action decisions must name the same actions with the same answers.
	if (actions.length !== Object.keys(decisions).length) throw unexpected();
	for (const action of actions) {
		if (!Object.hasOwn(decisions, action) || decisions[action]?.allowed !== allowed[action])
			throw unexpected();
	}
	return result;
}

export function checkedDescription<T extends ClientAccessDescriptionResult>(
	result: T,
	resource: Ref,
): T {
	if (result.ok && !same(result.access.resource, resource)) throw unexpected();
	return result;
}

export function checkedHistory<T extends ClientAuditHistoryResult>(result: T, resource: Ref): T {
	if (!result.ok) return result;
	if (!same(result.page.resource, resource)) throw unexpected();
	// Every event must be about this resource too, not only the page.
	for (const event of result.page.events) {
		if (event.resourceType !== resource.type || event.resourceId !== resource.id)
			throw unexpected();
	}
	return result;
}

export function checkedPage<T extends WireAccessiblePage>(page: T, type: string): T {
	if (page.resources.some((entry) => entry.resource.type !== type)) throw unexpected();
	return page;
}

export function checkedExplanation(
	result: HttpInspectionResult,
	request: {
		readonly resource: Ref;
		readonly action: string;
		readonly subject?: Ref;
		readonly field?: string;
	},
): HttpInspectionResult {
	if (!result.ok) return result;
	const e = result.explanation;
	if (!same(e.resource, request.resource) || e.action !== request.action) throw unexpected();
	// An answer for one field is not an answer for another field, or for the whole item.
	if (e.field !== request.field) throw unexpected();
	if (request.subject !== undefined && !same(e.target, request.subject)) throw unexpected();
	if (e.decision.allowed !== (e.decision.code === "ALLOWED")) throw unexpected();
	return result;
}
