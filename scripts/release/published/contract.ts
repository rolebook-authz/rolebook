/** The contract checks that every installed SDK client runs, from the shared conformance corpus. */
import { isDeepStrictEqual } from "node:util";
import { CheckError } from "./container/task";
import type { Reason } from "./reasons";

const CASES = ["check-allowed", "check-not-granted", "check-allowed-contradicts-code"];

type Ref = { type: string; id: string };
type Vector = {
	name: string;
	operation: string;
	scopeId: string;
	input: { check: { subject: Ref; resource: Ref; action: string; field?: string } };
	expectedRequest: { method: string; path: string; body: unknown };
	response: { status: number; headers: Record<string, string>; body: string; delayMs?: number };
	expected: { outcome: string; code?: string; requestId?: string };
	enforce: string;
};

export type CommandResult = {
	status: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	truncated: boolean;
};
export type StageResult = {
	commands: Record<string, CommandResult>;
	requests: unknown;
	stubError?: "STAGE_TIMEOUT" | "STAGE_CRASHED";
};

export type Contract = {
	/** What each consumer program gets after the address of the stub. */
	args: string[];
	headers: Record<string, string>;
	cases: { name: string; request: Vector["expectedRequest"]; line: string }[];
	responses: Vector["response"][];
};

/** The line a consumer prints for a typed result that is right in every part. */
function expectedLine({ expected, enforce }: Vector): string {
	const { outcome, code, requestId } = expected;
	if (outcome === "allowed" && enforce === "permit") return `allowed ${code} ${requestId} permit`;
	if (outcome === "denied" && enforce === "refuse") return `denied ${code} ${requestId} refuse`;
	if (outcome === "unavailable" && enforce === "refuse") return "unavailable protocol refuse";
	throw new CheckError("CONTRACT_INVALID");
}

export function readContract(corpus: string): Contract {
	try {
		const { client, mediaType, vectors } = JSON.parse(corpus) as {
			client: { token: string };
			mediaType: string;
			vectors: Vector[];
		};
		const chosen = CASES.map((name) => {
			const [vector, ...others] = vectors.filter((entry) => entry.name === name);
			if (!vector || others.length > 0 || vector.operation !== "check" || vector.response.delayMs)
				throw new CheckError("CONTRACT_INVALID", name);
			return vector;
		});
		const [first] = chosen as [Vector, ...Vector[]];
		const { subject, resource, action, field } = first.input.check;
		// A consumer asks the same question each time. Only the answers differ.
		if (
			field !== undefined ||
			chosen.some(
				({ scopeId, input }) => scopeId !== first.scopeId || !isDeepStrictEqual(input, first.input),
			)
		)
			throw new CheckError("CONTRACT_INVALID");
		return {
			args: [
				client.token,
				String(chosen.length),
				first.scopeId,
				subject.type,
				subject.id,
				resource.type,
				resource.id,
				action,
			],
			headers: {
				authorization: `Bearer ${client.token}`,
				"content-type": mediaType,
				accept: mediaType,
			},
			cases: chosen.map((vector) => ({
				name: vector.name,
				request: vector.expectedRequest,
				line: expectedLine(vector),
			})),
			responses: chosen.map(({ response }) => response),
		};
	} catch (error) {
		throw error instanceof CheckError ? error : new CheckError("CONTRACT_INVALID");
	}
}

/** Returns a command that succeeded. A timeout or a killed command proves nothing either way. */
export function requireSuccess(
	commands: StageResult["commands"] | undefined,
	id: string,
	reason: Reason,
): CommandResult {
	const result = commands?.[id];
	if (!result) throw new CheckError("STAGE_CRASHED");
	if (result.timedOut) throw new CheckError("STAGE_TIMEOUT");
	if (result.status === null && !result.truncated) throw new CheckError("STAGE_CRASHED");
	if (result.status !== 0 || result.truncated) throw new CheckError(reason);
	return result;
}

function sent(found: unknown, request: Vector["expectedRequest"], headers: Contract["headers"]) {
	const { method, path, headers: received, body } = found as Record<string, unknown>;
	if (method !== request.method || path !== request.path || !Array.isArray(received)) return false;
	for (const [name, value] of Object.entries(headers)) {
		const values = received.filter((entry) => entry?.[0] === name).map((entry) => entry[1]);
		if (!isDeepStrictEqual(values, [value])) return false;
	}
	// The stub decodes JSON while it can still detect duplicate member names.
	return isDeepStrictEqual(body, request.body);
}

/** Requires the exact requests, one for each case, and the right typed result for every answer. */
export function checkContract(contract: Contract, result: StageResult | null): void {
	const requests = Array.isArray(result?.requests) ? result.requests : [];
	// A partial snapshot can prove an extra or incorrect request, never a missing one.
	if (requests.length > contract.cases.length) throw new CheckError("SDK_CONTRACT_FAILED");
	for (const [index, { name, request }] of contract.cases.entries()) {
		const found = requests[index];
		if (found != null && !sent(found, request, contract.headers))
			throw new CheckError("SDK_CONTRACT_FAILED", name);
	}
	const { stdout, stderr } = requireSuccess(result?.commands, "client", "SDK_CONTRACT_FAILED");
	// A healthy client can report a transport error when the stub fails to reply.
	if (result?.stubError !== undefined)
		throw new CheckError(result.stubError === "STAGE_TIMEOUT" ? "STAGE_TIMEOUT" : "STAGE_CRASHED");
	const lines = stdout.split("\n");
	for (const [index, { name, line }] of contract.cases.entries())
		if (lines[index] !== line) throw new CheckError("SDK_CONTRACT_FAILED", name);
	if (lines.length !== contract.cases.length + 1 || lines.at(-1) !== "" || stderr !== "")
		throw new CheckError("SDK_CONTRACT_FAILED");
	if (
		requests.length !== contract.cases.length ||
		requests.includes(null) ||
		requests.includes(undefined)
	)
		throw new CheckError("SDK_CONTRACT_FAILED");
}
