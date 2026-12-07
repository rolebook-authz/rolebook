import canonicalize from "canonicalize";
import { CompactSign, compactVerify, base64url } from "jose";
import { visit } from "jsonc-parser";
import {
	captureCheckpointContext,
	captureCheckpointPayload,
	canonicalCheckpointFloors,
	checkpointCompatibility,
	checkpointLimits,
	compareCheckpointFloors,
	type CheckpointAuthority,
	type CheckpointContext,
	type CheckpointObservationRegistry,
	type CheckpointPayload,
	type CheckpointSnapshot,
} from "./checkpoint-contract.js";

export type CheckpointUnavailableReason =
	| "invalid_checkpoint"
	| "expired_checkpoint"
	| "incompatible_checkpoint"
	| "revoked_checkpoint"
	| "dependency_unavailable"
	| "epoch_unavailable"
	| "unsupported_mode"
	| "projection_expired"
	| "unmet_floor"
	| "waiter_capacity_exceeded"
	| "deadline_exceeded"
	| "cancelled";
export type CheckpointResult<T> =
	| { readonly status: "ok"; readonly value: T }
	| { readonly status: "unavailable"; readonly reason: CheckpointUnavailableReason };
export interface CheckpointKey {
	readonly issuer: string;
	readonly keyId: string;
	readonly algorithm: "HS256";
	readonly state: "staged" | "signing" | "verify-only" | "revoked";
	readonly notBeforeMs: number;
	readonly signUntilMs: number;
	readonly verifyUntilMs: number;
	readonly secret: Uint8Array;
}
export interface CheckpointTrustedState {
	readonly keyring: {
		readonly generation: string;
		readonly observedAtMs: number;
		readonly expiresAtMs: number;
		/** Null permits immediate revocation of the last signer and verification-only deployments. */
		readonly signingKeyId: string | null;
		readonly keys: readonly CheckpointKey[];
	};
	readonly epochLease: {
		readonly authority: Omit<CheckpointAuthority, "restoreEpoch">;
		readonly restoreEpoch: string;
		readonly generation: string;
		readonly observedAtMs: number;
		readonly expiresAtMs: number;
	};
}
export interface CheckpointCodecOptions {
	readonly issuer: string;
	readonly audience: string;
	readonly authority: Omit<CheckpointAuthority, "restoreEpoch">;
	/** Trusted wall clock; failure or rollback never falls back to Date.now. */
	readonly now: () => number;
	readonly trustedState: CheckpointTrustedState;
	readonly clockSkewMs?: number;
	/** Per factory; may only lower the 32-operation ceiling. No queued crypto work. */
	readonly maxInFlight?: number;
	/** May only lower 1000ms. Timed-out crypto retains its slot until it actually settles. */
	readonly operationTimeoutMs?: number;
}
export interface CheckpointIssueInput {
	readonly context: CheckpointContext;
	readonly registry: CheckpointObservationRegistry;
	readonly snapshot: CheckpointSnapshot;
	readonly ttlMs: number;
}
export interface CheckpointCodec {
	issue(
		input: CheckpointIssueInput,
	): Promise<CheckpointResult<{ readonly token: string; readonly checkpoint: CheckpointPayload }>>;
	verify(input: {
		readonly token: string;
		readonly expected: CheckpointContext;
	}): Promise<CheckpointResult<CheckpointPayload>>;
	/** Trusted administration only. Replacements invalidate every in-flight operation. */
	replaceTrustedState(next: CheckpointTrustedState): void;
}
const encoder = new TextEncoder();
function fail(): never {
	throw new TypeError("Invalid Rolebook checkpoint configuration");
}
const unavailable = (reason: CheckpointUnavailableReason): CheckpointResult<never> =>
	Object.freeze({ status: "unavailable", reason });
const ok = <T>(value: T): CheckpointResult<T> => Object.freeze({ status: "ok", value });
const integer = (value: unknown, min: number, max: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const timestamp = (value: unknown): value is number =>
	integer(value, 0, checkpointLimits.maxUnixMs);
function record(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		fail();
	const descriptors = Object.getOwnPropertyDescriptors(value);
	const keys = Reflect.ownKeys(descriptors);
	if (
		required.some((key) => !Object.hasOwn(descriptors, key)) ||
		keys.some(
			(key) =>
				typeof key !== "string" ||
				![...required, ...optional].includes(key) ||
				!descriptors[key]?.enumerable ||
				!("value" in descriptors[key]),
		)
	)
		fail();
	return Object.fromEntries(
		Object.entries(descriptors).map(([key, property]) => [key, property.value]),
	);
}
/** Bounded own-data copy before library serialization or trusted snapshot property reads. */
function copyData(value: unknown): unknown {
	let nodes = 0,
		stringBytes = 0;
	const copy = (v: unknown, depth: number): unknown => {
		if (++nodes > checkpointLimits.maxNodes || depth > checkpointLimits.maxDepth) fail();
		if (typeof v === "string") {
			if (v.length > checkpointLimits.encodedBytes || !v.isWellFormed()) fail();
			stringBytes += encoder.encode(v).length;
			if (stringBytes > checkpointLimits.encodedBytes) fail();
			return v;
		}
		if (v === null || typeof v === "boolean") return v;
		if (typeof v === "number") {
			if (!Number.isFinite(v)) fail();
			return v;
		}
		if (!v || typeof v !== "object") fail();
		if (Array.isArray(v)) {
			const ds: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(v);
			const length = ds.length?.value;
			if (
				!integer(length, 0, checkpointLimits.maxNodes) ||
				Reflect.ownKeys(ds).length !== length + 1
			)
				fail();
			const result: unknown[] = [];
			for (let i = 0; i < length; i++) {
				const d = ds[String(i)];
				if (!d?.enumerable || !("value" in d)) fail();
				result.push(copy(d.value, depth + 1));
			}
			return Object.freeze(result);
		}
		if (![Object.prototype, null].includes(Object.getPrototypeOf(v))) fail();
		const ds = Object.getOwnPropertyDescriptors(v);
		const result: Record<string, unknown> = Object.create(null);
		for (const key of Reflect.ownKeys(ds)) {
			if (
				typeof key !== "string" ||
				key.length > checkpointLimits.encodedBytes ||
				!key.isWellFormed() ||
				!ds[key]?.enumerable ||
				!("value" in ds[key])
			)
				fail();
			result[key] = copy(ds[key].value, depth + 1);
		}
		return Object.freeze(result);
	};
	return copy(value, 1);
}
function identifier(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value.isWellFormed() ||
		Array.from(value).some((character) => {
			const code = character.charCodeAt(0);
			return code <= 31 || (code >= 127 && code <= 159);
		}) ||
		encoder.encode(value).length < 1 ||
		encoder.encode(value).length > 128
	)
		fail();
	return value;
}
function generation(value: unknown): string {
	if (
		typeof value !== "string" ||
		!/^(0|[1-9][0-9]{0,18})$/.test(value) ||
		BigInt(value) > 9223372036854775807n
	)
		fail();
	return value;
}
function canonical(value: unknown): string {
	const text = canonicalize(value);
	if (typeof text !== "string") fail();
	return text;
}
function authority(value: unknown): Omit<CheckpointAuthority, "restoreEpoch"> {
	const row = record(value, ["application", "environment", "tenant", "authoritySet"]);
	// Reuse the exact shared tenant/identifier rules rather than invent a second grammar.
	const context = captureCheckpointContext({
		issuer: "config",
		audience: "config",
		authority: { ...row, restoreEpoch: "config" },
		principal: { type: "user", id: "config" },
		operationScope: {
			kind: "resource",
			resourceType: "resource",
			resourceId: "config",
			incarnation: "config",
		},
		profile: "local-authority-v1",
	});
	const { restoreEpoch: _epoch, ...captured } = context.authority;
	return Object.freeze(captured);
}
function captureState(
	value: unknown,
	boundAuthority: Omit<CheckpointAuthority, "restoreEpoch">,
	issuer: string,
): CheckpointTrustedState {
	const row = record(value, ["keyring", "epochLease"]);
	const ring = record(row.keyring, [
		"generation",
		"observedAtMs",
		"expiresAtMs",
		"signingKeyId",
		"keys",
	]);
	const epoch = record(row.epochLease, [
		"authority",
		"restoreEpoch",
		"generation",
		"observedAtMs",
		"expiresAtMs",
	]);
	for (const lease of [ring, epoch])
		if (
			!timestamp(lease.observedAtMs) ||
			!timestamp(lease.expiresAtMs) ||
			lease.expiresAtMs <= lease.observedAtMs
		)
			fail();
	const epochAuthority = authority(epoch.authority);
	if (canonical(epochAuthority) !== canonical(boundAuthority)) fail();
	if (
		!Array.isArray(ring.keys) ||
		ring.keys.length > 32 ||
		Reflect.ownKeys(ring.keys).length !== ring.keys.length + 1
	)
		fail();
	const keys: CheckpointKey[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < ring.keys.length; i++) {
		const property = Object.getOwnPropertyDescriptor(ring.keys, String(i));
		if (!property?.enumerable || !("value" in property)) fail();
		const key = record(property.value, [
			"issuer",
			"keyId",
			"algorithm",
			"state",
			"notBeforeMs",
			"signUntilMs",
			"verifyUntilMs",
			"secret",
		]);
		const keyId = identifier(key.keyId);
		if (
			key.issuer !== issuer ||
			seen.has(keyId) ||
			key.algorithm !== "HS256" ||
			typeof key.state !== "string" ||
			!["staged", "signing", "verify-only", "revoked"].includes(key.state)
		)
			fail();
		seen.add(keyId);
		if (
			!timestamp(key.notBeforeMs) ||
			!timestamp(key.signUntilMs) ||
			!timestamp(key.verifyUntilMs) ||
			key.notBeforeMs >= key.signUntilMs ||
			key.signUntilMs > key.verifyUntilMs
		)
			fail();
		if (
			!(key.secret instanceof Uint8Array) ||
			Object.getPrototypeOf(key.secret) !== Uint8Array.prototype ||
			Reflect.ownKeys(key.secret).some(
				(k) => typeof k !== "string" || !/^(0|[1-9][0-9]*)$/.test(k),
			) ||
			key.secret.length < 32 ||
			key.secret.length > 64
		)
			fail();
		const secret = new Uint8Array(key.secret.length);
		secret.set(key.secret);
		keys.push(
			Object.freeze({
				issuer,
				keyId,
				algorithm: "HS256",
				state: key.state as CheckpointKey["state"],
				notBeforeMs: key.notBeforeMs,
				signUntilMs: key.signUntilMs,
				verifyUntilMs: key.verifyUntilMs,
				secret,
			}),
		);
	}
	const signer = ring.signingKeyId === null ? null : identifier(ring.signingKeyId);
	if (signer !== null && !keys.some((key) => key.keyId === signer && key.state === "signing"))
		fail();
	return Object.freeze({
		keyring: Object.freeze({
			generation: generation(ring.generation),
			observedAtMs: ring.observedAtMs as number,
			expiresAtMs: ring.expiresAtMs as number,
			signingKeyId: signer,
			keys: Object.freeze(keys),
		}),
		epochLease: Object.freeze({
			authority: epochAuthority,
			restoreEpoch: identifier(epoch.restoreEpoch),
			generation: generation(epoch.generation),
			observedAtMs: epoch.observedAtMs as number,
			expiresAtMs: epoch.expiresAtMs as number,
		}),
	});
}
function ringIdentity(ring: CheckpointTrustedState["keyring"]): string {
	return canonical({
		...ring,
		keys: ring.keys.map((key) => ({ ...key, secret: base64url.encode(key.secret) })),
	});
}
function parseCanonical(bytes: Uint8Array): unknown {
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	if (text.startsWith("\uFEFF")) fail();
	const stack: (Set<string> | null)[] = [];
	let nodes = 0;
	const begin = (keys: Set<string> | null) => {
		if (stack.length >= checkpointLimits.maxDepth || ++nodes > checkpointLimits.maxNodes) fail();
		stack.push(keys);
	};
	visit(
		text,
		{
			onObjectBegin: () => begin(new Set()),
			onArrayBegin: () => begin(null),
			onObjectEnd: () => {
				stack.pop();
			},
			onArrayEnd: () => {
				stack.pop();
			},
			onObjectProperty: (key) => {
				const keys = stack.at(-1);
				if (!keys || keys.has(key) || !key.isWellFormed()) fail();
				keys.add(key);
			},
			onLiteralValue: (value: unknown) => {
				if (typeof value === "string" && !value.isWellFormed()) fail();
			},
			onError: () => fail(),
		},
		{ disallowComments: true, allowTrailingComma: false, allowEmptyContent: false },
	);
	const value: unknown = JSON.parse(text);
	if (canonical(value) !== text) fail();
	return value;
}
function segment(value: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) fail();
	const bytes = base64url.decode(value);
	if (base64url.encode(bytes) !== value) fail();
	return bytes;
}
function parseToken(token: unknown): { token: string; keyId: string; payload: CheckpointPayload } {
	if (typeof token !== "string" || token.length > checkpointLimits.encodedBytes) fail();
	const parts = token.split(".");
	if (parts.length !== 3) fail();
	const [head, body, signature] = parts;
	if (!head || !body || !signature || head.length > 683 || signature.length !== 43) fail();
	const headerBytes = segment(head);
	if (headerBytes.length > 512 || segment(signature).length !== 32) fail();
	const header = record(parseCanonical(headerBytes), ["alg", "kid", "typ", "v"]);
	if (header.alg !== "HS256" || header.typ !== "rolebook-consistency+jws" || header.v !== 1) fail();
	return {
		token,
		keyId: identifier(header.kid),
		payload: captureCheckpointPayload(parseCanonical(segment(body))),
	};
}

/** Optional authenticated freshness input only; never an authorization grant or restore deployment. */
export function createCheckpointCodec(options: CheckpointCodecOptions): CheckpointCodec {
	const config = record(
		options,
		["issuer", "audience", "authority", "now", "trustedState"],
		["clockSkewMs", "maxInFlight", "operationTimeoutMs"],
	);
	const issuer = identifier(config.issuer),
		audience = identifier(config.audience),
		boundAuthority = authority(config.authority);
	if (typeof config.now !== "function") fail();
	const clock = config.now as () => number;
	const skew = config.clockSkewMs ?? 0,
		limit = config.maxInFlight ?? 32,
		timeoutMs = config.operationTimeoutMs ?? 1000;
	if (!integer(skew, 0, 30000) || !integer(limit, 1, 32) || !integer(timeoutMs, 1, 1000)) fail();
	let state = captureState(config.trustedState, boundAuthority, issuer);
	let highWater = -1,
		active = 0;
	const now = (): number => {
		const value = clock();
		if (!timestamp(value) || value < highWater) fail();
		highWater = value;
		return value;
	};
	const availability = (
		current: CheckpointTrustedState,
		time: number,
	): CheckpointUnavailableReason | undefined => {
		if (time < current.keyring.observedAtMs || time >= current.keyring.expiresAtMs)
			return "dependency_unavailable";
		if (time < current.epochLease.observedAtMs || time >= current.epochLease.expiresAtMs)
			return "epoch_unavailable";
		return undefined;
	};
	const matchesFactory = (context: CheckpointContext, current: CheckpointTrustedState): boolean =>
		context.issuer === issuer &&
		context.audience === audience &&
		canonical(context.authority) ===
			canonical({ ...boundAuthority, restoreEpoch: current.epochLease.restoreEpoch });
	const validity = (
		payload: CheckpointPayload,
		key: CheckpointKey,
		time: number,
	): CheckpointUnavailableReason | undefined => {
		if (
			key.state === "revoked" ||
			key.state === "staged" ||
			time < key.notBeforeMs ||
			time >= key.verifyUntilMs ||
			payload.issuedAtMs < key.notBeforeMs ||
			payload.issuedAtMs >= key.signUntilMs
		)
			return "invalid_checkpoint";
		if (payload.issuedAtMs > time + skew) return "invalid_checkpoint";
		if (payload.expiresAtMs <= time - skew) return "expired_checkpoint";
		return undefined;
	};
	const perform = <T>(
		captured: CheckpointTrustedState,
		work: () => Promise<CheckpointResult<T>>,
		finalValidity: (time: number) => CheckpointUnavailableReason | undefined,
	): Promise<CheckpointResult<T>> => {
		if (active >= limit) return Promise.resolve(unavailable("dependency_unavailable"));
		active++;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const pending = Promise.resolve()
			.then(work)
			.then((result) => {
				if (state !== captured) return unavailable("dependency_unavailable");
				const time = now();
				const reason =
					availability(captured, time) ??
					(result.status === "ok" ? finalValidity(time) : undefined);
				if (state !== captured) return unavailable("dependency_unavailable");
				return reason ? unavailable(reason) : result;
			})
			.catch(() => unavailable("dependency_unavailable"))
			.finally(() => {
				active--;
			});
		const expired = new Promise<CheckpointResult<T>>((resolve) => {
			timer = setTimeout(() => resolve(unavailable("dependency_unavailable")), timeoutMs);
		});
		return Promise.race([pending, expired]).finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		});
	};
	return Object.freeze({
		async verify(
			input: Parameters<CheckpointCodec["verify"]>[0],
		): Promise<CheckpointResult<CheckpointPayload>> {
			let parsed: ReturnType<typeof parseToken>, expected: CheckpointContext;
			try {
				const row = record(input, ["token", "expected"]);
				parsed = parseToken(row.token);
				expected = captureCheckpointContext(row.expected);
			} catch {
				return unavailable("invalid_checkpoint");
			}
			const captured = state;
			let time: number;
			try {
				time = now();
			} catch {
				return unavailable("dependency_unavailable");
			}
			const absent = availability(captured, time);
			if (absent) return unavailable(absent);
			const key = captured.keyring.keys.find((candidate) => candidate.keyId === parsed.keyId);
			if (!key) return unavailable("invalid_checkpoint");
			return perform(
				captured,
				async () => {
					try {
						await compactVerify(parsed.token, key.secret, { algorithms: ["HS256"] });
					} catch {
						return unavailable("invalid_checkpoint");
					}
					if (!matchesFactory(expected, captured)) return unavailable("incompatible_checkpoint");
					const compatible = checkpointCompatibility(parsed.payload, expected);
					return compatible === "compatible" ? ok(parsed.payload) : unavailable(compatible);
				},
				(finalTime) => validity(parsed.payload, key, finalTime),
			);
		},
		async issue(
			input: CheckpointIssueInput,
		): Promise<
			CheckpointResult<{ readonly token: string; readonly checkpoint: CheckpointPayload }>
		> {
			let context: CheckpointContext,
				snapshot: CheckpointSnapshot,
				registry: CheckpointObservationRegistry,
				ttlMs: number;
			try {
				const row = record(input, ["context", "registry", "snapshot", "ttlMs"]);
				context = captureCheckpointContext(row.context);
				snapshot = copyData(row.snapshot) as CheckpointSnapshot;
				registry = row.registry as CheckpointObservationRegistry;
				if (!integer(row.ttlMs, 1, checkpointLimits.maxLifetimeMs)) fail();
				ttlMs = row.ttlMs;
			} catch {
				return unavailable("invalid_checkpoint");
			}
			const captured = state;
			let time: number;
			try {
				time = now();
			} catch {
				return unavailable("dependency_unavailable");
			}
			const absent = availability(captured, time);
			if (absent) return unavailable(absent);
			if (!matchesFactory(context, captured)) return unavailable("incompatible_checkpoint");
			const key = captured.keyring.keys.find(
				(candidate) => candidate.keyId === captured.keyring.signingKeyId,
			);
			if (
				!key ||
				key.state !== "signing" ||
				time < key.notBeforeMs ||
				time >= key.signUntilMs ||
				time >= key.verifyUntilMs
			)
				return unavailable("dependency_unavailable");
			let payload: CheckpointPayload;
			try {
				if (timestamp(snapshot.validUntilMs) && snapshot.validUntilMs <= time)
					return unavailable("projection_expired");
				payload = captureCheckpointPayload({
					...context,
					schema: 1,
					checkpointId: base64url.encode(crypto.getRandomValues(new Uint8Array(16))),
					issuedAtMs: time,
					expiresAtMs: Math.min(
						time + ttlMs,
						snapshot.validUntilMs,
						captured.keyring.expiresAtMs,
						captured.epochLease.expiresAtMs,
						key.verifyUntilMs,
					),
					floors: canonicalCheckpointFloors(snapshot.observations.map((entry) => entry.floor)),
				});
				const comparison = compareCheckpointFloors(payload, context, registry, snapshot, time);
				if (comparison.status === "unavailable") return unavailable(comparison.reason);
				if (comparison.status !== "met") return unavailable("unmet_floor");
			} catch {
				return unavailable("invalid_checkpoint");
			}
			const payloadBytes = encoder.encode(canonical(payload));
			const header = JSON.parse(
				canonical({ alg: "HS256", kid: key.keyId, typ: "rolebook-consistency+jws", v: 1 }),
			);
			const encodedSize =
				base64url.encode(encoder.encode(canonical(header))).length +
				base64url.encode(payloadBytes).length +
				45;
			if (encodedSize > checkpointLimits.encodedBytes) return unavailable("invalid_checkpoint");
			return perform(
				captured,
				async () => {
					const token = await new CompactSign(payloadBytes)
						.setProtectedHeader(header)
						.sign(key.secret);
					return ok(Object.freeze({ token, checkpoint: payload }));
				},
				(finalTime) =>
					finalTime >= key.signUntilMs
						? "dependency_unavailable"
						: finalTime >= snapshot.validUntilMs
							? "projection_expired"
							: validity(payload, key, finalTime),
			);
		},
		replaceTrustedState(next: CheckpointTrustedState): void {
			let captured: CheckpointTrustedState;
			try {
				captured = captureState(next, boundAuthority, issuer);
				for (const [before, after, beforeIdentity, afterIdentity] of [
					[
						state.keyring.generation,
						captured.keyring.generation,
						ringIdentity(state.keyring),
						ringIdentity(captured.keyring),
					],
					[
						state.epochLease.generation,
						captured.epochLease.generation,
						canonical(state.epochLease),
						canonical(captured.epochLease),
					],
				] as const)
					if (
						BigInt(after) < BigInt(before) ||
						(after === before && beforeIdentity !== afterIdentity)
					)
						fail();
			} catch {
				fail();
			}
			state = captured;
		},
	});
}
