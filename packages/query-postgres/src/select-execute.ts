import { page } from "./checked.js";
import { keyValue } from "./codecs.js";
import { scopedCursor } from "./cursor.js";
import { authorizedRoot } from "./database.js";
import { resolvePlan } from "./domain.js";
import { type registerExecutor, type Snapshot } from "./lease.js";
import { readRows } from "./read.js";
import type { Frontier } from "./request.js";
import {
	statement,
	projectionStatement,
	seekParts,
	type Projection,
	type Shape,
} from "./select-sql.js";
import type { CapturedOptions } from "./select-types.js";
import { captureSelect, selectScope } from "./select.js";
import { ListError, type Scalar, type ColumnCodec, type KeyCodec } from "./types.js";
import { decodeScalar, expression } from "./wire.js";

function failed(): never {
	throw new ListError("TRANSACTION_FAILED");
}

// Parameter input must be checked even when an empty universe or a denied
// class lets the planner skip a predicate. No data arithmetic runs here.
async function casts({ client }: Snapshot, shape: Shape | Projection) {
	const values: Scalar[] = [];
	const fields: string[] = [];
	function cast(codec: ColumnCodec, value: Scalar) {
		if (value !== null)
			fields.push(
				`${expression(`$${values.push(value)}`, codec)}::pg_catalog.text AS c${fields.length}`,
			);
	}
	for (const t of shape.request.terms) cast(t.column.codec, t.value);
	if (shape.operation !== "projectPage")
		for (const t of shape.terms)
			cast(t.field.observable.column.codec, "pattern" in t ? t.pattern : t.value);
	if (!fields.length) return;
	const rows = await readRows(
		client,
		{ text: `SELECT ${fields.join(", ")}`, values },
		fields.length,
		"REQUEST_INVALID",
	);
	if (rows.length !== 1 || rows[0]?.some((v) => typeof v !== "string")) failed();
}

function decode(codec: ColumnCodec | "rank" | "count", value: unknown, major: number) {
	if (codec === "count") {
		if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) failed();
		return BigInt(value);
	}
	if (codec === "rank") {
		if (typeof value !== "string" || !/^[a-f0-9]{8}$/.test(value)) failed();
		const bytes = Buffer.from(value, "hex");
		const rank = new DataView(bytes.buffer, bytes.byteOffset, 4).getFloat32(0);
		if (!Number.isFinite(rank) || rank < 0) failed();
		return rank;
	}
	return decodeScalar(codec, value, major);
}

async function execute(
	snapshot: Snapshot,
	shape: Shape,
	options: Extract<CapturedOptions, { mode: "database" }>,
) {
	await casts(snapshot, shape);
	const plan = resolvePlan(snapshot, options.strategy);
	const parts = shape.operation === "select" ? seekParts(snapshot, shape) : [];
	const cursor =
		shape.operation === "select"
			? scopedCursor(
					options.cursorKey,
					options.selectCursorBytes,
					selectScope(options, shape, plan.strategy),
					shape.after,
					snapshot.source.key.codec,
					snapshot.major,
					parts,
				)
			: null;
	const root = await authorizedRoot(snapshot, shape.request, plan);
	const { text, values, fields } = statement(snapshot, shape, root, cursor?.after ?? null, parts);
	const result = await readRows(
		snapshot.client,
		{ text, values },
		fields.length,
		"TRANSACTION_FAILED",
	);
	if (
		result.length > shape.limit + 1 ||
		(shape.operation === "aggregate" && !shape.group.length && result.length !== 1)
	)
		failed();
	let last: Frontier | undefined;
	const rows = result.map((row, index) => {
		const output: Record<string, unknown> = Object.create(null);
		const tuple: Scalar[] = [];
		for (const [i, { codec }] of fields.entries()) {
			const value = decode(codec, row[i], snapshot.major);
			const entry = shape.project[i];
			if (entry) output[entry.alias] = value;
			else if (i === fields.length - 1) {
				const key = keyValue(snapshot.source.key.codec as KeyCodec, value, "RESOURCE_INVALID");
				if (index === shape.limit - 1) last = { key, values: tuple };
			} else {
				if (value === null && !parts[tuple.length]?.nullable) failed();
				tuple.push(typeof value === "number" ? String(value) : (value as Scalar));
			}
		}
		return Object.freeze(output);
	});
	const more = rows.length > shape.limit;
	const visible = Object.freeze(rows.slice(0, shape.limit));
	if (!cursor) return Object.freeze({ rows: visible, state: more ? "truncated" : "end" });
	return Object.freeze({
		rows: visible,
		state: more ? "more" : "end",
		cursor: more ? cursor.seal(last ?? failed()) : null,
	});
}

function invalidPage(): never {
	throw new ListError("RESOURCE_INVALID");
}

async function reconstruct(snapshot: Snapshot, shape: Projection, keys: readonly string[]) {
	if (!keys.length) return Object.freeze([]);
	const result = await readRows(
		snapshot.client,
		projectionStatement(snapshot, shape, keys),
		shape.project.length + 1,
		"TRANSACTION_FAILED",
	);
	if (result.length !== keys.length) invalidPage();
	const pending = new Set(keys);
	const byKey = new Map<string, Readonly<Record<string, unknown>>>();
	for (const row of result) {
		const key = row[shape.project.length];
		if (typeof key !== "string" || !pending.delete(key)) invalidPage();
		const output: Record<string, unknown> = Object.create(null);
		for (const [i, entry] of shape.project.entries())
			output[entry.alias] = decodeScalar(
				entry.expression.observable.column.codec,
				row[i],
				snapshot.major,
			);
		byKey.set(key, Object.freeze(output));
	}
	return Object.freeze(keys.map((key) => byKey.get(key) ?? invalidPage()));
}

export function selectMethods(
	run: Awaited<ReturnType<typeof registerExecutor>>,
	options: CapturedOptions,
) {
	if (options.mode === "checked")
		return {
			async projectPage(query: unknown, input: unknown) {
				const shape = captureSelect(options, run.major, "projectPage", query, input);
				if (shape.operation !== "projectPage") failed();
				return run(shape.context, async (snapshot) => {
					await casts(snapshot, shape);
					const { request, cursorBytes } = shape;
					const parts = request.parts.map(({ column }) => ({
						codec: column.codec,
						nullable: !snapshot.admission.nonNull.includes(column.name),
					}));
					const cursor = scopedCursor(
						options.cursorKey,
						cursorBytes,
						selectScope(options, shape),
						request.after,
						snapshot.source.key.codec,
						snapshot.major,
						parts,
					);
					const checked = await page(
						snapshot,
						{ ...request, after: cursor.after },
						options.scanBudget,
					);
					const rows = await reconstruct(snapshot, shape, checked.keys);
					return Object.freeze({
						rows,
						state: checked.state,
						cursor: checked.cursor ? cursor.seal(checked.cursor) : null,
					});
				});
			},
		};
	function method(operation: "select" | "aggregate") {
		return async (query: unknown, input: unknown) => {
			const ast = captureSelect(options, run.major, operation, query, input);
			if (ast.operation === "projectPage" || options.mode !== "database") failed();
			return run(ast.context, (s) => execute(s, ast, options));
		};
	}
	return { select: method("select"), aggregate: method("aggregate") };
}
