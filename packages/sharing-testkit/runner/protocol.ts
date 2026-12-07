import { isAbsolute } from "node:path";
import {
	type CoreFixtureReport,
	type CoreFixtureSourceMetadata,
	isPlainJsonObject,
} from "../src/core-decision-report.js";

export const WORKER_JOB_TYPE = "rolebook-test-job" as const;
export const WORKER_RESULT_TYPE = "rolebook-test-result" as const;
export const WORKER_PROTOCOL_VERSION = 1 as const;
export const MAX_IPC_PAYLOAD_BYTES = 2_097_152;

export interface WorkerJobPayload {
	readonly type: typeof WORKER_JOB_TYPE;
	readonly version: typeof WORKER_PROTOCOL_VERSION;
	readonly inputPath: string;
	readonly invocationCwd: string;
	readonly metadata: CoreFixtureSourceMetadata;
}

export interface WorkerResultPayload {
	readonly type: typeof WORKER_RESULT_TYPE;
	readonly version: typeof WORKER_PROTOCOL_VERSION;
	readonly declaredCaseIds?: readonly string[];
	readonly report: CoreFixtureReport;
}

export function isValidWorkerJobPayload(value: unknown): value is WorkerJobPayload {
	if (!isPlainJsonObject(value)) {
		return false;
	}
	const keys = Object.keys(value);
	if (
		keys.length !== 5 ||
		!keys.includes("type") ||
		!keys.includes("version") ||
		!keys.includes("inputPath") ||
		!keys.includes("invocationCwd") ||
		!keys.includes("metadata")
	) {
		return false;
	}
	if (
		value.type !== WORKER_JOB_TYPE ||
		value.version !== WORKER_PROTOCOL_VERSION ||
		typeof value.inputPath !== "string" ||
		value.inputPath.length === 0 ||
		value.inputPath.includes("\0") ||
		typeof value.invocationCwd !== "string" ||
		value.invocationCwd.length === 0 ||
		value.invocationCwd.includes("\0") ||
		!isAbsolute(value.invocationCwd) ||
		!isPlainJsonObject(value.metadata)
	) {
		return false;
	}
	const meta = value.metadata;
	const metaKeys = Object.keys(meta);
	if (
		metaKeys.length !== 3 ||
		!metaKeys.includes("coreVersion") ||
		!metaKeys.includes("sourceRevision") ||
		!metaKeys.includes("sourceDirty") ||
		typeof meta.coreVersion !== "string" ||
		meta.coreVersion.length === 0 ||
		(meta.sourceRevision !== null &&
			(typeof meta.sourceRevision !== "string" ||
				!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(meta.sourceRevision))) ||
		(meta.sourceDirty !== null && typeof meta.sourceDirty !== "boolean")
	) {
		return false;
	}
	return true;
}
