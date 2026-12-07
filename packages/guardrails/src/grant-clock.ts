/**
 * Where a loaded grant's store time comes from at check time. `grantsFor()` notes, for each grant
 * object it returns, the store instant it read at and a reading of this process's monotonic clock.
 * A check then estimates the store's current time as that instant plus the monotonic time since,
 * which no change of the host's wall clock can move. The note lives here, keyed by the frozen grant
 * object, and never in the grant itself: a grant that was copied, serialized or rebuilt has no note
 * and is never live.
 *
 * The table is shared through a registered symbol, so two copies of this package loaded in one
 * process (code in the same process is already trusted) recognize each other's grants. Each note
 * is checked when read, so an entry of another shape counts as no note.
 */

interface LoadNote {
	readonly storeTime: number;
	readonly mark: number;
}

const TABLE = Symbol.for("@rolebook/guardrails/grant-notes");
const shared = globalThis as { [TABLE]?: WeakMap<object, unknown> };
if (!(shared[TABLE] instanceof WeakMap)) shared[TABLE] = new WeakMap();
const notes: WeakMap<object, unknown> = shared[TABLE];

let monotonic: () => number = () => performance.now();

/** A monotonic clock reading, to take before the store's time is sampled. */
export function mark(): number {
	return monotonic();
}

/**
 * Note that `grant` was read from the store at `storeTime`, with `taken` a `mark()` from before that
 * time was sampled: the elapsed time then covers the whole lookup, so the estimate can only run
 * ahead of the store's true time.
 */
export function noteLoaded(grant: object, storeTime: number, taken: number = monotonic()): void {
	notes.set(grant, Object.freeze({ storeTime, mark: taken }));
}

/** The store's estimated current time for a grant `grantsFor()` returned, or undefined. */
export function storeTimeOf(grant: unknown): number | undefined {
	if (grant === null || typeof grant !== "object") return undefined;
	const note = notes.get(grant) as Partial<LoadNote> | undefined;
	if (
		note === undefined ||
		typeof note.storeTime !== "number" ||
		typeof note.mark !== "number" ||
		!Number.isFinite(note.storeTime) ||
		!Number.isFinite(note.mark)
	)
		return undefined;
	return note.storeTime + (monotonic() - note.mark);
}

/** Tests only: replace the monotonic clock. Returns a function that restores it. */
export function useMonotonicClock(clock: () => number): () => void {
	const previous = monotonic;
	monotonic = clock;
	return () => {
		monotonic = previous;
	};
}
