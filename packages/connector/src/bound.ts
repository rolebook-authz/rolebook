/** A host or store call that did not settle in time. Its effect, if any, is unknown. */
export class CallTimedOut extends Error {
	constructor() {
		super("Call timed out");
	}
}

/**
 * Wait for `work` at most `ms`. `work` is invoked synchronously, in the caller's continuation, so a
 * clock check just before it is not separated from the call. A call that is given up on keeps
 * running: only waiting stops, so a caller treats its outcome as unknown.
 */
export function bounded<T>(work: () => Promise<T> | T, ms: number): Promise<T> {
	let started: Promise<T>;
	try {
		started = Promise.resolve(work());
	} catch (error) {
		started = Promise.reject(error);
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new CallTimedOut()), ms);
	});
	return Promise.race([started, timeout]).finally(() => clearTimeout(timer));
}

const RETRYABLE_SQLITE = /^SQLITE_(BUSY|LOCKED)(_[A-Z]+)?$/;
/** SQLite's primary result codes for a busy or locked database. */
const busyResult = (value: unknown) =>
	typeof value === "number" && Number.isInteger(value) && [5, 6].includes(value & 0xff);

/**
 * A statement that lost a race for the database and changed nothing: a PostgreSQL serialization
 * failure or deadlock, or SQLite reporting the database busy or locked, as a string code
 * (`SQLITE_BUSY`) or a numeric result code (`node:sqlite` reports `ERR_SQLITE_ERROR` with
 * `errcode`). Causes are followed.
 */
export function serializationFailure(error: unknown): boolean {
	for (let current = error, depth = 0; current && depth < 5; depth++) {
		const { code, errcode, rawCode, extendedCode, cause } = current as Record<string, unknown>;
		if (code === "40001" || code === "40P01") return true;
		if (typeof code === "string" && RETRYABLE_SQLITE.test(code)) return true;
		if (busyResult(errcode) || busyResult(rawCode) || busyResult(extendedCode)) return true;
		current = cause;
	}
	return false;
}

/** A failure that happened before any effect and can be retried: a timeout or a lost race. */
export function retryableBeforeEffect(error: unknown): boolean {
	return error instanceof CallTimedOut || serializationFailure(error);
}
