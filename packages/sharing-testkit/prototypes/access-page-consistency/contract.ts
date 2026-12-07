/**
 * TEST-ONLY. Barrier gates for the ROLEBOOK-33 strict listing acceptance suites (memory,
 * PostgreSQL 18 and file-WAL SQLite). Nothing in this directory may be imported by production
 * (`src/`) code, and nothing here is exported from any package root.
 */

/** A promise a test resolves by hand: the barrier every interleaving in these suites is built on. */
export interface Gate {
	readonly promise: Promise<void>;
	release(): void;
}

export function createGate(): Gate {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}
