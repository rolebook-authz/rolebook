import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import { validKey } from "./codecs.js";
import type { Snapshot } from "./lease.js";
import type { capturePage, Frontier } from "./request.js";
import type { CapturedOptions } from "./select-types.js";
import {
	ListError,
	type KeyCodec,
	type ColumnCodec,
	type QueryOptions,
	type DatabaseOptions,
	type Scalar,
} from "./types.js";
import { scalar } from "./wire.js";

const aad = Buffer.from("rolebook.query-postgres.cursor.v1");
const algorithm = "aes-256-gcm";

function invalid(): never {
	throw new ListError("CURSOR_INVALID");
}

function decode(encoded: string | undefined, length: number) {
	if (!encoded || encoded.length !== Math.ceil((length * 4) / 3)) invalid();
	const bytes = Buffer.from(encoded, "base64url");
	if (bytes.length !== length || bytes.toString("base64url") !== encoded) invalid();
	return bytes;
}

function seal(key: Uint8Array, bytes: number, scope: string, position: Frontier) {
	const json = JSON.stringify([scope, position.values, position.key]);
	const length = Buffer.byteLength(json);
	if (length > bytes - 4) throw new ListError("PLAN_UNSUPPORTED");
	const plain = Buffer.alloc(bytes);
	plain.writeUInt32BE(length);
	plain.write(json, 4);
	const iv = randomBytes(12);
	const cipher = createCipheriv(algorithm, key, iv, { authTagLength: 16 });
	cipher.setAAD(aad);
	const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
	return [
		"1",
		iv.toString("base64url"),
		encrypted.toString("base64url"),
		cipher.getAuthTag().toString("base64url"),
	].join(".");
}

function open(key: Uint8Array, bytes: number, token: string): unknown {
	// Bound work before splitting or invoking the permissive base64 decoder.
	if (token.length !== 4 + 16 + Math.ceil((bytes * 4) / 3) + 22) invalid();
	const [version, iv, data, tag] = token.split(".");
	if (version !== "1") invalid();
	const cipher = createDecipheriv(algorithm, key, decode(iv, 12), { authTagLength: 16 });
	cipher.setAAD(aad);
	cipher.setAuthTag(decode(tag, 16));
	const plain = Buffer.concat([cipher.update(decode(data, bytes)), cipher.final()]);
	const end = 4 + plain.readUInt32BE();
	if (end > bytes || plain.subarray(end).some((byte) => byte !== 0)) invalid();
	const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
		plain.subarray(4, end),
	);
	return JSON.parse(json);
}

// Only captured registry data and normalized operands go into the canonical
// writer. Its input is independent of the Core policy and resource budgets.
export function cursorFor(
	options: Required<QueryOptions | DatabaseOptions> | CapturedOptions,
	{ context, major, admission }: Snapshot,
	{ sort, request: { parts, terms, after } }: ReturnType<typeof capturePage>,
	resolved?: "domain" | "occurring",
) {
	const { source, authorityTables, tenantSetting, cursorKey, mode } = options;
	if (mode === "database" && !resolved) invalid();
	const bytes = sort.cursorBytes ?? 2048;
	const registry = [
		source,
		authorityTables,
		"dimensions" in options ? options.dimensions : [],
		mode === "database" ? options.equalityFacts : [],
		tenantSetting,
		...("dimensions" in options ? [options.selectCursorBytes] : []),
	];
	const filters = terms.map(({ name, op, value }) => [name, op, value]);
	const scope = createHash("sha256")
		.update(
			canonicalValueJson([
				1,
				registry,
				mode === "database" ? [mode, options.strategy, resolved] : mode,
				context.tenant,
				context.actor.type,
				context.actor.id,
				context.session,
				filters,
				[sort.name, sort.parts, bytes],
			]),
		)
		.digest("base64url");
	return scopedCursor(
		cursorKey,
		bytes,
		scope,
		after,
		source.key.codec,
		major,
		parts.map(({ column }) => ({
			codec: column.codec,
			nullable: !admission.nonNull.includes(column.name),
		})),
	);
}

export function scopedCursor(
	cursorKey: Uint8Array,
	bytes: number,
	scope: string,
	after: string | null,
	keyCodec: ColumnCodec,
	major: number,
	parts: readonly { codec: ColumnCodec | "rank"; nullable: boolean }[],
) {
	function read(): Frontier | null {
		if (after === null) return null;
		try {
			const tuple = open(cursorKey, bytes, after);
			if (!Array.isArray(tuple) || tuple.length !== 3 || tuple[0] !== scope) invalid();
			const [, values, key] = tuple;
			if (
				!validKey(keyCodec as KeyCodec, key) ||
				!Array.isArray(values) ||
				values.length !== parts.length
			)
				invalid();
			for (const [i, { codec, nullable }] of parts.entries()) {
				const value: unknown = values[i];
				if (
					value === null
						? !nullable
						: codec === "rank"
							? !validRank(value)
							: !scalar(codec, value, major, false)
				)
					invalid();
			}
			return Object.freeze({ key, values: Object.freeze(values as Scalar[]) });
		} catch {
			invalid();
		}
	}
	return { after: read(), seal: (position: Frontier) => seal(cursorKey, bytes, scope, position) };
}

function validRank(value: unknown) {
	if (typeof value !== "string") return false;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 && Math.fround(n) === n && String(n) === value;
}
