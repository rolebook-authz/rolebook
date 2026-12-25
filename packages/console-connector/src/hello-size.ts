import {
	type Frame,
	type Hello,
	MAX_FRAME_BYTES,
	withinJsonBounds,
} from "@rolebook/console-protocol";

/** Whether the console's parser admits `frame`: its UTF-8 size, JSON values and nesting. */
export function fitsFrame(frame: Frame, limit: number = MAX_FRAME_BYTES): boolean {
	const text = JSON.stringify(frame);
	return Buffer.byteLength(text) <= limit && withinJsonBounds(text);
}

/**
 * The `hello` to send within `MAX_FRAME_BYTES`, `MAX_FRAME_NODES`, and `MAX_FRAME_DEPTH`, or
 * undefined when none fits.
 *
 * A hello that fits is sent unchanged. Otherwise the per-tenant role-set report is what grows with
 * the number of enabled tenants, so it is cut: tenants are kept in ascending ID order while the
 * frame fits all three parser bounds, and `tenantRolesTruncated: true` says the report is
 * incomplete. Leaving a tenant out is safe, because the report only tells the console which sets
 * this connector already holds: a tenant it does not list gets its set sent again, and a set
 * already in place is confirmed without a write. When even an empty report does not fit (an
 * oversized or over-nested application schema), there is no hello to send, and reconnecting would
 * only be refused again with 4400.
 */
export function fitHello(frame: Hello, limit: number = MAX_FRAME_BYTES): Hello | undefined {
	if (fitsFrame(frame, limit)) return frame;
	const empty: Hello = { ...frame, tenantRoles: {}, tenantRolesTruncated: true };
	if (!fitsFrame(empty, limit)) return undefined;
	const entries = Object.entries(frame.tenantRoles).sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	// `Object.fromEntries` defines own properties, so a tenant named `__proto__` stays a tenant.
	const withCount = (count: number): Hello => ({
		...empty,
		tenantRoles: Object.fromEntries(entries.slice(0, count)),
	});
	let lo = 0;
	let hi = entries.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (fitsFrame(withCount(mid), limit)) lo = mid;
		else hi = mid - 1;
	}
	return withCount(lo);
}
