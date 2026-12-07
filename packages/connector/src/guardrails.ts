import { createHash } from "node:crypto";
import { canonicalJson } from "@rolebook/connector-protocol";
import { bounded } from "./bound.js";
import type { ConnectorStateStore } from "./state-store.js";

/** The state-store key of the recorded active set. */
export const GUARDRAILS_KEY = "guardrails";

/**
 * What every process runs before a set was ever activated: no policies. A fresh document each
 * time, since the compiler may change the one it is given.
 */
const emptySet = () => ({ format: "rolebook.guardrails/1", policies: [] });

const HASH = /^[a-f0-9]{64}$/;

/** The SHA-256 of the canonical JSON of a document: the hash `guardrails.activate` carries. */
export const guardrailsHash = (document: unknown) =>
	createHash("sha256").update(canonicalJson(document)).digest("hex");

/** The recorded active set. Written only by `guardrails.activate`, one whole record at a time. */
export interface StoredGuardrails {
	readonly number: number;
	readonly hash: string;
	readonly document: unknown;
}

/** The record as it is stored: canonical, so the same set is always the same string. */
export const storedGuardrails = (record: StoredGuardrails) =>
	canonicalJson({ number: record.number, hash: record.hash, document: record.document });

/**
 * Read a stored record's number and hash. Absent is null. A record that is not one throws: the
 * caller reports an error rather than a guess.
 */
export function parseStoredGuardrails(raw: string | undefined): StoredGuardrails | null {
	if (raw === undefined) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		// One message for every record that is not one; the parser's own may quote the record.
		throw new Error("Invalid stored guardrails");
	}
	if (value === null || typeof value !== "object") throw new Error("Invalid stored guardrails");
	const { number, hash, document } = value as Record<string, unknown>;
	if (
		typeof number !== "number" ||
		!Number.isSafeInteger(number) ||
		number < 0 ||
		typeof hash !== "string" ||
		!HASH.test(hash) ||
		document === undefined
	)
		throw new Error("Invalid stored guardrails");
	return { number, hash, document };
}

/** The guardrails are not known well enough to run: never loaded, or not confirmed recently. */
export class ConsoleGuardrailsUnavailable extends Error {
	constructor(readonly reason: "not_loaded" | "stale") {
		super(reason === "stale" ? "Guardrails are stale" : "Guardrails are not loaded");
		this.name = "ConsoleGuardrailsUnavailable";
	}
}

export interface ConsoleGuardrailsOptions<TGuardrails> {
	/**
	 * Validate and compile a `rolebook.guardrails/1` document, or throw. Pass `createGuardrails`
	 * from `@rolebook/guardrails`. It must answer synchronously: a promise is refused. A set it
	 * refuses is never recorded or run. It is given its own copy of the document.
	 */
	readonly compile: (document: unknown) => TGuardrails;
	/**
	 * The connector's state store, which holds the recorded active set. Pass the same object the
	 * connector is given: the connector refuses an instance that reads another one.
	 */
	readonly state: Pick<ConnectorStateStore, "read">;
	/**
	 * How long a started instance waits after one read before the next, and the longest one read
	 * may take. Integer 100..300_000; default 5_000.
	 */
	readonly refreshMs?: number;
	/**
	 * How long the store's agreement with the running set stays good. Past it `current()` throws,
	 * so a process that cannot confirm its set stops deciding instead of running one that may have
	 * been replaced. Integer from three times `refreshMs` to 86_400_000. A read confirms from the
	 * moment it began, the next one begins `refreshMs` after it ended, and each may take
	 * `refreshMs`: two successful reads can be that far apart, so anything shorter would deny
	 * between them. Default 60_000, or three times `refreshMs` when that is larger.
	 */
	readonly maxStaleMs?: number;
	/**
	 * Called once with each read that failed, a read `load()` rejected with included. What it
	 * throws is ignored.
	 */
	readonly onError?: (error: unknown) => void;
	/** Monotonic milliseconds. Default `performance.now`. */
	readonly now?: () => number;
}

/**
 * The guardrail set this process runs: the one recorded in the connector's state store, compiled.
 * `guardrails.activate` records a set there; every process that shares the store, with or without
 * a console connection, picks it up on its next successful read.
 */
export interface ConsoleGuardrails<TGuardrails> {
	/**
	 * The compiled active set, for `createGuardedAuthorizer(authorizer, guardrails.current)`.
	 * Throws `ConsoleGuardrailsUnavailable` until a read succeeded, and again when the store last
	 * agreed with the running set more than `maxStaleMs` ago: a guarded check that the roles allow
	 * then answers `GUARDRAIL_ERROR`, a denial, rather than deciding without guardrails.
	 */
	readonly current: () => TGuardrails;
	/**
	 * The number and hash of the set this process last loaded: null when no set was ever
	 * activated, undefined before the first one. It stays the same while `current()` throws
	 * because the set went stale.
	 */
	readonly active: { readonly number: number; readonly hash: string } | null | undefined;
	/**
	 * Read the store now. Rejects when the read fails, when the record cannot be run, and when the
	 * record is older than the set this process runs.
	 */
	load(): Promise<void>;
	/** Read the store now, and again `refreshMs` after each read ends. Failures go to `onError`. */
	start(): void;
	stop(): void;
}

/** What the connector needs from an instance and an application does not. */
export interface GuardrailsInternals {
	/** The store the instance reads, to compare with the connector's own. */
	readonly state: object;
	/** The instance's clock, never going backward; NaN when it cannot be read. */
	now(): number;
	/** The set this process last loaded. */
	active(): { readonly number: number; readonly hash: string } | null | undefined;
	/** Compile a copy of a document. Throws for a set that cannot be run here. */
	compile(document: unknown): unknown;
	/**
	 * Check that a stored record can be run here, without running it. Null when there is none;
	 * throws for a record that is not one, whose document its hash does not name, or that the
	 * compiler refuses.
	 */
	verify(raw: string | undefined): { readonly number: number; readonly hash: string } | null;
	/**
	 * Run a set the store is known to have held at `at`, as its stored string `raw`. A set below
	 * the one this process runs, or another set under its number, is left alone: false.
	 */
	adopt(
		active: { readonly number: number; readonly hash: string },
		compiled: unknown,
		raw: string,
		at: number,
	): boolean;
}

const internals = new WeakMap<object, GuardrailsInternals>();

/** The connector's side of an instance, or undefined for anything `createConsoleGuardrails` did not make. */
export function guardrailsInternals(value: unknown): GuardrailsInternals | undefined {
	return value !== null && typeof value === "object" ? internals.get(value) : undefined;
}

function integer(value: unknown, fallback: number, min: number, max: number, name: string) {
	const chosen = value ?? fallback;
	if (typeof chosen !== "number" || !Number.isInteger(chosen) || chosen < min || chosen > max)
		throw new TypeError(`Invalid ${name}`);
	return chosen;
}

const OLDER = "The stored guardrails are older than the set this process runs";

export function createConsoleGuardrails<TGuardrails>(
	options: ConsoleGuardrailsOptions<TGuardrails>,
): ConsoleGuardrails<TGuardrails> {
	if (!options || typeof options !== "object") throw new TypeError("Invalid guardrails options");
	const { state } = options;
	if (typeof options.compile !== "function") throw new TypeError("Invalid guardrails compiler");
	if (!state || typeof state !== "object" || typeof state.read !== "function")
		throw new TypeError("Invalid state");
	if (options.onError !== undefined && typeof options.onError !== "function")
		throw new TypeError("Invalid guardrails error handler");
	if (options.now !== undefined && typeof options.now !== "function")
		throw new TypeError("Invalid guardrails clock");
	const refreshMs = integer(options.refreshMs, 5_000, 100, 300_000, "guardrails refresh interval");
	const maxStaleMs = integer(
		options.maxStaleMs,
		Math.max(60_000, 3 * refreshMs),
		3 * refreshMs,
		86_400_000,
		"guardrails staleness bound",
	);
	const sample = options.now ?? (() => performance.now());
	const report = options.onError;

	let active: { readonly number: number; readonly hash: string } | null | undefined;
	let compiled: TGuardrails | undefined;
	/** The stored string `active` was loaded from, absent included. An equal read is agreement. */
	let verified: { readonly raw: string | undefined } | undefined;
	/**
	 * When the store was last known to hold `active`, in clock time. It belongs to that one set:
	 * a set that replaces it starts from its own observation, never from its predecessor's.
	 */
	let confirmedAt = Number.NEGATIVE_INFINITY;
	/** Counts sets taken from an activation in this process, which a read in flight predates. */
	let adoptions = 0;
	let reading: Promise<void> | undefined;
	/** The latest store call that has not settled, and when it was made, in clock time. */
	let outstanding: { readonly since: number } | undefined;
	let latest = Number.NEGATIVE_INFINITY;
	let run = 0;
	let running = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	/** The clock, held to its largest reading; NaN for a reading that is not a finite number. */
	function now(): number {
		const at: unknown = sample();
		if (typeof at !== "number" || !Number.isFinite(at)) return Number.NaN;
		latest = Math.max(latest, at);
		return latest;
	}

	/**
	 * The store held `active` at `at`. For the set already running, agreement only moves later.
	 * For a set that has just replaced another, it starts over. A time that is not one confirms
	 * nothing either way.
	 */
	function confirm(at: number, replaced: boolean) {
		if (replaced) confirmedAt = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
		else if (Number.isFinite(at)) confirmedAt = Math.max(confirmedAt, at);
	}

	function compile(document: unknown): TGuardrails {
		const result: unknown = options.compile(document);
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function") &&
			typeof (result as { then?: unknown }).then === "function"
		) {
			// A set is run only once it is known to compile. The promise is not waited for.
			(result as PromiseLike<unknown>).then(undefined, () => undefined);
			throw new TypeError("The guardrails compiler must answer synchronously");
		}
		return result as TGuardrails;
	}

	/** A record's number and hash, once its document is the one its hash names. */
	function checked(raw: string) {
		const stored = parseStoredGuardrails(raw) as StoredGuardrails;
		if (guardrailsHash(stored.document) !== stored.hash)
			throw new Error("Stored guardrails do not match their hash");
		return stored;
	}

	/** Bring this process to what the store held at `at`, or throw without confirming anything. */
	function apply(raw: string | undefined, at: number, since: number) {
		if (verified && verified.raw === raw) {
			confirm(at, false);
			return;
		}
		let replaced = false;
		// A read that began before an activation in this process says nothing about it.
		const overtaken = adoptions !== since;
		if (raw === undefined) {
			// Nothing was ever activated. Once a set runs here, an absent record is older than it.
			if (active !== undefined) {
				if (overtaken) return;
				throw new Error(OLDER);
			}
			compiled = compile(emptySet());
			active = null;
			replaced = true;
		} else {
			const stored = checked(raw);
			if (active != null && stored.number < active.number) {
				if (overtaken) return;
				throw new Error(OLDER);
			}
			if (active != null && stored.number === active.number) {
				if (stored.hash !== active.hash)
					throw new Error("Stored guardrails changed under their number");
			} else {
				compiled = compile(stored.document);
				active = Object.freeze({ number: stored.number, hash: stored.hash });
				replaced = true;
			}
		}
		verified = { raw };
		confirm(at, replaced);
	}

	async function read() {
		// The read is dated from before it began: that is when the store is known to have agreed.
		const at = now();
		// A store call that was given up on is not joined by another while it may still answer.
		// One that has not answered for `maxStaleMs` is taken for lost, so a store that recovers
		// is read again, and at most one more call is left waiting each `maxStaleMs`. A clock that
		// cannot be read shows no such age, so nothing is taken for lost by it.
		if (outstanding && !(Number.isFinite(at) && at - outstanding.since > maxStaleMs))
			throw new Error("A guardrails read is still running");
		const since = adoptions;
		const raw = await bounded(() => {
			const call = Promise.resolve(state.read(GUARDRAILS_KEY));
			// Dated by the last reading the clock gave, when it gives none now.
			const mine = { since: Number.isFinite(at) ? at : latest };
			outstanding = mine;
			const settled = () => {
				if (outstanding === mine) outstanding = undefined;
			};
			call.then(settled, settled);
			return call;
		}, refreshMs);
		apply(raw, at, since);
	}

	function failed(error: unknown) {
		try {
			const answer: unknown = report?.(error);
			// A handler that returns a promise is not waited for, and its rejection is dropped.
			if (answer !== null && typeof answer === "object" && "then" in answer)
				Promise.resolve(answer).then(undefined, () => undefined);
		} catch {
			// Diagnostics only.
		}
	}

	function load(): Promise<void> {
		reading ??= read()
			.catch((error: unknown) => {
				// Reported once per read, however many callers share it.
				failed(error);
				throw error;
			})
			.finally(() => {
				reading = undefined;
			});
		return reading;
	}

	const instance: ConsoleGuardrails<TGuardrails> = Object.freeze({
		current() {
			if (active === undefined) throw new ConsoleGuardrailsUnavailable("not_loaded");
			// A clock that cannot be read is no evidence that the set is recent.
			if (!(now() - confirmedAt <= maxStaleMs)) throw new ConsoleGuardrailsUnavailable("stale");
			return compiled as TGuardrails;
		},
		get active() {
			return active;
		},
		load,
		start() {
			if (running) return;
			running = true;
			const mine = ++run;
			const live = () => running && run === mine;
			// The next read is timed from the end of the last, so reads never overlap.
			const wait = () => {
				if (!live()) return;
				timer = setTimeout(next, refreshMs);
				(timer as { unref?: () => void }).unref?.();
			};
			const next = () => {
				if (live()) load().then(wait, wait);
			};
			next();
		},
		stop() {
			running = false;
			clearTimeout(timer);
			timer = undefined;
		},
	});
	internals.set(instance, {
		state,
		now,
		active: () => active,
		// The compiler gets a copy, so nothing it does to the document reaches the record.
		compile: (document) => compile(structuredClone(document)),
		verify(raw) {
			if (raw === undefined) return null;
			if (verified && verified.raw === raw && active) return active;
			const stored = checked(raw);
			compile(stored.document);
			return { number: stored.number, hash: stored.hash };
		},
		adopt(next, value, raw, at) {
			// Only forward, and never another set under the same number.
			if (
				active != null &&
				(next.number < active.number ||
					(next.number === active.number && next.hash !== active.hash))
			)
				return false;
			const replaced = active?.number !== next.number;
			compiled = value as TGuardrails;
			active = Object.freeze({ number: next.number, hash: next.hash });
			verified = { raw };
			adoptions++;
			confirm(at, replaced);
			return true;
		},
	});
	return instance;
}
