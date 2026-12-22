import type { CheckedPage } from "./checked.js";
import { keyValue } from "./codecs.js";
import { enumerate, type resolvePlan } from "./domain.js";
import { predicatesFor } from "./filter.js";
import { inverse, type Partition } from "./inverse.js";
import type { Snapshot } from "./lease.js";
import { occurring } from "./occurring.js";
import { readRows } from "./read.js";
import { mappedRoot } from "./relationship-sql.js";
import type { Request } from "./request.js";
import { orderedRows, root } from "./scan.js";
import { ordering } from "./seek.js";
import { ListError, type KeyCodec, type Scalar } from "./types.js";
import { decodeScalar, projection } from "./wire.js";

export async function authorizedRoot(
	snapshot: Snapshot,
	request: Request,
	resolved: ReturnType<typeof resolvePlan>,
	render?: (
		partition: Partition,
		enums: Readonly<Record<string, string>>,
		values: Scalar[],
		snapshot: Snapshot,
		resolved: ReturnType<typeof resolvePlan>,
	) => string,
) {
	const { source, context } = snapshot;
	const partition =
		resolved.strategy === "domain"
			? enumerate(snapshot, resolved)
			: await occurring(snapshot, request, resolved.plan);
	const { prefix, scan, enumTypes } = root(snapshot, []);
	const fixed: Scalar[] = [context.tenant];
	const predicates = predicatesFor(source.tenant, request.terms, enumTypes, fixed, prefix);
	predicates.push(
		render
			? render(partition, enumTypes, fixed, snapshot, resolved)
			: inverse(partition, enumTypes, fixed, snapshot),
	);
	return {
		prefix,
		scan: mappedRoot(snapshot, scan, fixed, partition.plan),
		enumTypes,
		where: predicates.join(" AND "),
		fixed,
	};
}

export async function selection(
	snapshot: Snapshot,
	request: Request,
	resolved: ReturnType<typeof resolvePlan>,
	render?: (
		partition: Partition,
		enums: Readonly<Record<string, string>>,
		values: Scalar[],
		snapshot: Snapshot,
		resolved: ReturnType<typeof resolvePlan>,
	) => string,
) {
	const { source, admission, major, client } = snapshot;
	const { prefix, scan, enumTypes, where, fixed } = await authorizedRoot(
		snapshot,
		request,
		resolved,
		render,
	);
	return {
		async count() {
			const text = `SELECT count(*)::pg_catalog.text AS c0 FROM ${scan} WHERE ${where}`;
			const rows = await readRows(client, { text, values: fixed }, 1, "REQUEST_INVALID");
			const value = rows[0]?.[0];
			if (rows.length !== 1 || typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value))
				throw new ListError("TRANSACTION_FAILED");
			return BigInt(value);
		},
		async page(): Promise<CheckedPage> {
			const { parts, size, after } = request;
			const order = ordering(source.key, parts, enumTypes, admission.nonNull, prefix);
			const fields = [source.key, ...parts.map((p) => p.column)].map((c, i) =>
				projection(c, i, enumTypes[c.name], prefix),
			);
			const rows = await orderedRows(
				client,
				scan,
				fields,
				where,
				order,
				fixed.slice(),
				after,
				size + 1,
			);
			const positions = rows.map((row) =>
				Object.freeze({
					key: keyValue(source.key.codec as KeyCodec, row[0], "RESOURCE_INVALID"),
					values: Object.freeze(
						parts.map(({ column }, i) => decodeScalar(column.codec, row[i + 1], major) as Scalar),
					),
				}),
			);
			const keys = Object.freeze(positions.slice(0, size).map((p) => p.key));
			const last = positions[size - 1];
			return last && positions.length > size
				? Object.freeze({ keys, state: "more", cursor: last })
				: Object.freeze({ keys, state: "end", cursor: null });
		},
	};
}
