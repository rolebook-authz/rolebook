import { types } from "node:util";
import {
	createAuthorizer,
	definePolicy,
	type BindInput,
	type RolebookPolicy,
} from "@rolebook/core";
import type { PoolClient } from "pg";
import type { Admission } from "./admission.js";
import { readAuthority } from "./authority-read.js";
import { stableBinding } from "./binding.js";
import { fixedRowCertificate } from "./certificate.js";
import { fields, own } from "./descriptor.js";
import { ListError, type ListContext, type QueryLease, type QueryOptions } from "./types.js";

// A transparent proxy could change the subject between identity inspection
// and Core's snapshot. Reject proxies before Core walks either graph. Leave
// shape, bounds, cycles and assignment semantics to Core.
function inspectData(value: unknown, seen = new WeakSet<object>()) {
	if (types.isProxy(value)) throw new ListError("AUTHORITY_INVALID");
	if (value === null || typeof value !== "object" || seen.has(value)) return;
	seen.add(value);
	for (const key of Object.keys(value)) {
		// Core decides where undefined is valid. The descriptor capture helper
		// rejects it everywhere, including optional top-level binding fields.
		const property = Object.getOwnPropertyDescriptor(value, key);
		if (!property || !Object.hasOwn(property, "value")) throw new ListError("AUTHORITY_INVALID");
		inspectData(property.value, seen);
	}
}

function preflight(
	result: unknown,
	source: QueryOptions["source"],
	context: ListContext,
	admission: Admission,
) {
	fields(result, "policy", "binding");
	const raw = own(result as object, "policy");
	const original = own(result as object, "binding") as BindInput;
	inspectData(raw);
	inspectData(original);
	const binding = admission.database ? stableBinding(original) : original;
	const subject = own(binding, "subject") as object;
	const type = own(subject, "type");
	const id = own(subject, "id");
	// definePolicy returns the immutable canonical input cached by createAuthorizer.
	const policy: RolebookPolicy = definePolicy(raw as Parameters<typeof definePolicy>[0]);
	const bound = createAuthorizer(policy).bind(binding);
	if (
		bound.allowedScopes({ permission: source.permission, scopeType: source.type }).kind ===
			"invalid" ||
		type !== context.actor.type ||
		id !== context.actor.id
	)
		throw new ListError("AUTHORITY_INVALID");
	return {
		bound,
		analysisInput: admission.database ? { policy, binding } : undefined,
		certified: fixedRowCertificate(source, policy, admission.storageCertified),
	};
}

// Await may bypass an ordinary Promise's .then. Awaiting a Promise subclass
// instead uses its public .then in Node and Bun. The lease drains the original
// request separately so its internal handlers never count as observations.
class LeaseRead<T> extends Promise<T> {
	readonly #observe: () => void;

	static override get [Symbol.species]() {
		return Promise;
	}

	constructor(request: Promise<T>, observe: () => void) {
		super((resolve, reject) => {
			void request.then(resolve, reject);
		});
		this.#observe = observe;
		// The resolver may discard a rejected read. Its failure is already
		// latched on request, and awaiting this promise must still reject.
		void super.then(undefined, () => {});
	}

	// oxlint-disable-next-line unicorn/no-thenable -- this is a Promise, and await must observe it
	override then<A = T, B = never>(
		fulfilled?: ((value: T) => A | PromiseLike<A>) | null,
		rejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
	): Promise<A | B> {
		// Forward the same obligation through .then() and .catch() until
		// a fulfillment handler actually receives the successful result.
		if (typeof fulfilled !== "function")
			return new LeaseRead(super.then<A, B>(fulfilled, rejected), this.#observe);
		return super.then((value) => {
			this.#observe();
			return fulfilled(value);
		}, rejected);
	}

	override finally(cleanup?: (() => void) | null): Promise<T> {
		// A finally callback receives no value. Let a native promise perform
		// cleanup, then track the forwarded result just as for catch.
		return new LeaseRead(super.then().finally(cleanup), this.#observe);
	}
}

function refusedRead(code: "LEASE_CLOSED" | "AUTHORITY_INVALID" | "TRANSACTION_FAILED") {
	const rejection = Promise.reject(new ListError(code));
	// Even a discarded overlapping or late read must not cause an unhandled
	// rejection. An explicit await still receives the original rejection.
	void rejection.catch(() => {});
	return rejection;
}

export async function resolveAuthority(
	client: PoolClient,
	options: Pick<QueryOptions, "source" | "authorityTables" | "resolve">,
	admission: Admission,
	major: number,
	context: ListContext,
	instantMicros: bigint,
	healthy: () => void,
) {
	const { resolve, source, authorityTables } = options;
	let active = true;
	let failed: "AUTHORITY_INVALID" | "TRANSACTION_FAILED" | undefined;
	let pending: Promise<void> | undefined;
	let unobserved = 0;
	const read: QueryLease["read"] = (name, where) => {
		if (!active) return refusedRead("LEASE_CLOSED");
		try {
			healthy();
		} catch {
			failed = "TRANSACTION_FAILED";
		}
		if (pending || failed) {
			failed ??= "AUTHORITY_INVALID";
			return refusedRead(failed);
		}
		const request = readAuthority(
			client,
			admission,
			major,
			context.tenant,
			authorityTables.find((t) => t.name === name),
			where,
		);
		pending = request.then(
			() => {
				pending = undefined;
			},
			(error: unknown) => {
				pending = undefined;
				if (error instanceof ListError && error.code === "AUTHORITY_INVALID")
					failed ??= "AUTHORITY_INVALID";
				else failed = "TRANSACTION_FAILED";
			},
		);
		unobserved++;
		let observed = false;
		return new LeaseRead(request, () => {
			if (active && !observed) {
				observed = true;
				unobserved--;
			}
		});
	};
	const lease: QueryLease = Object.freeze({ context, instantMicros, read });
	let result: unknown;
	try {
		result = await resolve(lease);
	} catch {
		failed ??= "AUTHORITY_INVALID";
	} finally {
		active = false;
		if (pending || unobserved) failed ??= "AUTHORITY_INVALID";
		if (pending) await pending;
	}
	healthy();
	if (failed) throw new ListError(failed);
	try {
		return preflight(result, source, context, admission);
	} catch {
		throw new ListError("AUTHORITY_INVALID");
	}
}
