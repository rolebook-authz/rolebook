import { AUDIT_CURSOR_ID_BUDGET } from "./commands.js";
import { MAX_POLICY_COUNTER } from "./policy-store.js";
import { MAX_AUDIT_EVENT_ID_LENGTH, MAX_OPAQUE_ID_LENGTH } from "./types.js";

const LONGEST_INSTANT = new Date(-8_640_000_000_000_000).toISOString();
const DIGEST = `sha256:${"f".repeat(64)}`;
/** U+0001 serializes as the six-byte escape `\u0001`. */
const JSON_ESCAPE = "\u0001";
/** U+6F22 is left raw and occupies three UTF-8 bytes. */
const JSON_WIDE = "\u6f22";

/**
 * Admitted audit id with the longest UTF-8 JSON text.
 *
 * `validAuditEventId` caps UTF-16 units and JSON text length separately. An escape costs six JSON
 * characters and six UTF-8 bytes per unit. An unescaped character from U+0800 through U+FFFF costs
 * one JSON character and three UTF-8 bytes. Short escapes, ASCII, two-byte characters, and
 * supplementary planes buy fewer bytes per unit of either cap, so the longest encoding is the mix
 * of escapes and wide characters that spends both caps.
 */
function widestAuditId(): string {
	const escapeJson = JSON.stringify(JSON_ESCAPE).length - 2;
	const wideJson = JSON.stringify(JSON_WIDE).length - 2;
	const escapeBytes = Buffer.byteLength(JSON.stringify(JSON_ESCAPE).slice(1, -1), "utf8");
	const wideBytes = Buffer.byteLength(JSON_WIDE, "utf8");
	const contentBudget = AUDIT_CURSOR_ID_BUDGET - 2;
	const units = MAX_AUDIT_EVENT_ID_LENGTH;
	const maxControls = Math.min(units, Math.floor(contentBudget / escapeJson));
	let bestControls = 0;
	let bestBytes = -1;
	for (let controls = 0; controls <= maxControls; controls++) {
		const wide = Math.min(
			units - controls,
			Math.floor((contentBudget - escapeJson * controls) / wideJson),
		);
		const bytes = controls * escapeBytes + wide * wideBytes;
		if (bytes > bestBytes) {
			bestBytes = bytes;
			bestControls = controls;
		}
	}
	const wide = Math.min(
		units - bestControls,
		Math.floor((contentBudget - escapeJson * bestControls) / wideJson),
	);
	return JSON_ESCAPE.repeat(bestControls) + JSON_WIDE.repeat(wide);
}

/** Admitted audit id whose JSON text is the longest UTF-8 `validAuditEventId` allows. */
const WIDEST_AUDIT_ID = widestAuditId();
/** A max-length tenant id that JSON-escapes to six bytes per code unit. */
const WIDEST_TENANT_ID = JSON_ESCAPE.repeat(MAX_OPAQUE_ID_LENGTH);

function encodedCursor(kind: string, payload: unknown): number {
	return Buffer.from(JSON.stringify({ v: 1, kind, payload }), "utf8").toString("base64url").length;
}

/**
 * Longest policy-store cursor, in characters.
 *
 * Identifier checks budget JavaScript string length, and an audit id also has to fit a JSON text
 * budget. Cursors are base64url over UTF-8 JSON, so mixing JSON escapes with multibyte characters
 * in one audit id expands past either an all-escape id or an all-Han id, and a 128-character
 * tenant id of escapes expands past a fixed 512-character cap. This is the longest cursor the
 * memory, Postgres, and SQLite encoders can issue for an admitted identifier, including that mixed
 * audit id beside the earliest representable instant. A longer caller-supplied cursor is rejected.
 *
 * The other payload fields are bounded at the same write boundary. An audit id must pass
 * `validAuditEventId`. A tenant id must pass `validOpaqueId` (`MAX_OPAQUE_ID_LENGTH` UTF-16
 * units); a longer tenant id is not admitted, because this cap cannot cover an unbounded tenant
 * domain. A digest must match `POLICY_DIGEST`. A generation is at most `MAX_POLICY_COUNTER`.
 * An instant is a `Date`. Actor type, actor id, resource type, role name, and label are stored
 * on rows but are not copied into a cursor.
 */
export const MAX_POLICY_CURSOR_LENGTH = Math.max(
	encodedCursor("audit", { occurredAt: LONGEST_INSTANT, id: WIDEST_AUDIT_ID }),
	encodedCursor("audit", { occurredAt: -8_640_000_000_000_000, id: WIDEST_AUDIT_ID }),
	encodedCursor("tenant", { tenantId: WIDEST_TENANT_ID }),
	encodedCursor("tenants", { tenantId: WIDEST_TENANT_ID }),
	encodedCursor("version", { createdAt: LONGEST_INSTANT, digest: DIGEST }),
	encodedCursor("versions", { createdAt: LONGEST_INSTANT, digest: DIGEST }),
	encodedCursor("activation", { generation: MAX_POLICY_COUNTER.toString() }),
	encodedCursor("activations", { generation: MAX_POLICY_COUNTER.toString() }),
);
