import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	type Stats,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
	CoreFixtureRunnerError,
	createErrorReport,
	evaluatePreflightedSuite,
	isSafeFixtureId,
	MAX_FIXTURE_BYTES,
	parseFixtureSuiteBytes,
	preflightFixtureSuite,
	sha256HexBytes,
} from "../src/core-decision-fixtures.js";
import {
	isValidWorkerJobPayload,
	MAX_IPC_PAYLOAD_BYTES,
	WORKER_PROTOCOL_VERSION,
	WORKER_RESULT_TYPE,
	type WorkerJobPayload,
	type WorkerResultPayload,
} from "./protocol.js";

const STREAM_READ_CHUNK_BYTES = 65_536;

const DARWIN_SYSTEM_ROOT_FIRMLINKS: Readonly<Record<string, string>> = {
	var: "/private/var",
	tmp: "/private/tmp",
	etc: "/private/etc",
};

/**
 * Validates every path component with `lstat`, rejects symlinks/directories/FIFOs/devices/sockets,
 * opens with O_RDONLY | O_NOFOLLOW | O_NONBLOCK where supported, verifies regular file via `fstat`,
 * and reads at most once under the 4 MiB byte cap in <= 64 KiB chunks.
 */
/** Filesystem operations and platform used to classify and read the input file. */
export interface FixtureFileHost {
	readonly platform: NodeJS.Platform;
	readonly lstatSync: (path: string) => Pick<Stats, "isSymbolicLink" | "isDirectory" | "isFile">;
	readonly openSync: (path: string, flags: number) => number;
	readonly readSync: (
		fd: number,
		buffer: Buffer,
		offset: number,
		length: number,
		position: null,
	) => number;
}

const NODE_FIXTURE_FILE_HOST: FixtureFileHost = {
	platform: process.platform,
	lstatSync,
	openSync,
	readSync,
};

export function readRegularFixtureFileOnce(
	inputPath: string,
	invocationCwd: string,
	host: FixtureFileHost = NODE_FIXTURE_FILE_HOST,
): Uint8Array {
	if (
		inputPath.length === 0 ||
		inputPath.includes("\0") ||
		invocationCwd.length === 0 ||
		invocationCwd.includes("\0") ||
		!isAbsolute(invocationCwd) ||
		inputPath.endsWith("/")
	) {
		throw new CoreFixtureRunnerError("INPUT_IO", "Invalid input file path");
	}

	const combinedPath = isAbsolute(inputPath) ? inputPath : `${invocationCwd}/${inputPath}`;
	const rawSegments = combinedPath.split("/").filter((seg) => seg.length > 0 && seg !== ".");
	if (rawSegments.length === 0) {
		throw new CoreFixtureRunnerError("INPUT_IO", "Input path resolves to root directory");
	}

	let current = "/";
	for (let idx = 0; idx < rawSegments.length; idx += 1) {
		const seg = rawSegments[idx] as string;
		const isLast = idx === rawSegments.length - 1;
		if (seg === "..") {
			if (isLast) {
				throw new CoreFixtureRunnerError("INPUT_IO", "Input path cannot end with parent directory");
			}
			current = dirname(current);
			continue;
		}

		const candidate = join(current, seg);
		let st: ReturnType<FixtureFileHost["lstatSync"]>;
		try {
			st = host.lstatSync(candidate);
		} catch {
			throw new CoreFixtureRunnerError("INPUT_IO", "Failed to lstat path component");
		}

		if (st.isSymbolicLink()) {
			if (
				host.platform === "darwin" &&
				idx === 0 &&
				!isLast &&
				DARWIN_SYSTEM_ROOT_FIRMLINKS[seg] !== undefined
			) {
				current = candidate;
				continue;
			}
			throw new CoreFixtureRunnerError("INPUT_IO", "Symlink path component is not permitted");
		}

		if (!isLast) {
			if (!st.isDirectory()) {
				throw new CoreFixtureRunnerError(
					"INPUT_IO",
					"Intermediate path component is not a directory",
				);
			}
			current = candidate;
		} else {
			if (!st.isFile()) {
				throw new CoreFixtureRunnerError("INPUT_IO", "Target path is not a regular file");
			}
			current = candidate;
		}
	}

	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let fd: number;
	try {
		fd = host.openSync(current, openFlags);
	} catch {
		throw new CoreFixtureRunnerError("INPUT_IO", "Failed to open input file");
	}

	try {
		const fileStat = fstatSync(fd);
		if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
			throw new CoreFixtureRunnerError("INPUT_IO", "Opened descriptor is not a regular file");
		}

		const chunkBuf = Buffer.allocUnsafe(STREAM_READ_CHUNK_BYTES);
		const chunks: Uint8Array[] = [];
		let totalBytes = 0;

		while (true) {
			const bytesRead = host.readSync(fd, chunkBuf, 0, STREAM_READ_CHUNK_BYTES, null);
			if (bytesRead === 0) {
				break;
			}
			totalBytes += bytesRead;
			if (totalBytes > MAX_FIXTURE_BYTES) {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Input file exceeds 4 MiB limit");
			}
			chunks.push(Uint8Array.prototype.slice.call(chunkBuf, 0, bytesRead));
		}

		return Buffer.concat(chunks, totalBytes);
	} catch (error) {
		if (error instanceof CoreFixtureRunnerError) {
			throw error;
		}
		throw new CoreFixtureRunnerError("INPUT_IO", "Failed to read input file");
	} finally {
		closeSync(fd);
	}
}

export function executeWorkerJob(job: WorkerJobPayload): WorkerResultPayload {
	try {
		if (!isValidWorkerJobPayload(job)) {
			return {
				type: WORKER_RESULT_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				report: createErrorReport("RUNTIME_ERROR"),
			};
		}

		const bytes = readRegularFixtureFileOnce(job.inputPath, job.invocationCwd);
		const suiteDigest = sha256HexBytes(bytes);
		const parsed = parseFixtureSuiteBytes(bytes);
		const preflighted = preflightFixtureSuite(parsed);
		const declaredCaseIds = preflighted.cases.map((c) => c.id);
		const report = evaluatePreflightedSuite(preflighted, {
			suiteDigest,
			metadata: job.metadata,
		});

		return {
			type: WORKER_RESULT_TYPE,
			version: WORKER_PROTOCOL_VERSION,
			declaredCaseIds,
			report,
		};
	} catch (error) {
		if (error instanceof CoreFixtureRunnerError) {
			return {
				type: WORKER_RESULT_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				report: createErrorReport(
					error.code,
					error.caseId !== undefined && isSafeFixtureId(error.caseId) ? error.caseId : undefined,
				),
			};
		}
		return {
			type: WORKER_RESULT_TYPE,
			version: WORKER_PROTOCOL_VERSION,
			report: createErrorReport("RUNTIME_ERROR"),
		};
	}
}

export function runWorkerProcess(proc: {
	readonly send?: (message: unknown, callback?: (error: Error | null) => void) => boolean;
	readonly disconnect?: () => void;
	readonly on: (event: string, listener: (...args: unknown[]) => void) => unknown;
	exitCode?: number | undefined;
}): void {
	const send = proc.send;
	if (typeof send !== "function") {
		proc.exitCode = 2;
		return;
	}

	let handled = false;
	proc.on("message", (raw: unknown) => {
		if (handled) {
			proc.exitCode = 2;
			proc.disconnect?.();
			return;
		}
		handled = true;

		let result: WorkerResultPayload;
		try {
			const incomingJson = typeof raw === "string" ? raw : JSON.stringify(raw);
			if (
				typeof incomingJson !== "string" ||
				Buffer.byteLength(incomingJson, "utf8") > MAX_IPC_PAYLOAD_BYTES
			) {
				result = {
					type: WORKER_RESULT_TYPE,
					version: WORKER_PROTOCOL_VERSION,
					report: createErrorReport("RUNTIME_ERROR"),
				};
			} else {
				const decoded: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
				result = executeWorkerJob(decoded as WorkerJobPayload);
			}
		} catch {
			result = {
				type: WORKER_RESULT_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				report: createErrorReport("RUNTIME_ERROR"),
			};
		}

		const serializedResult = JSON.stringify(result);
		if (Buffer.byteLength(serializedResult, "utf8") > MAX_IPC_PAYLOAD_BYTES) {
			proc.exitCode = 2;
			proc.disconnect?.();
			return;
		}

		send(result, (err) => {
			if (err) {
				proc.exitCode = 2;
			}
			proc.disconnect?.();
		});
	});
}
