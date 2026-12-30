import { z } from "zod";
import { CommandName, commandSchemas } from "./commands.js";
import { MAX_FRAME_BYTES, MAX_FRAME_DEPTH, MAX_FRAME_NODES } from "./constants.js";
import { DecisionBatch, DecisionAck, DecisionNack } from "./decision-events.js";
import { AppSchema, Counter, Hash, OpaqueId, OutboxEvent, Timestamp } from "./wire.js";
export const Capability = z.enum([
	"directory",
	"access.read",
	// The signed .v2 reads also require their original capability.
	"read.v2",
	"access.explain",
	"sharing.execute",
	"command.lookup",
	"policy.console",
	"policy.preview",
	"tenantRoles",
	"guardrails",
	"audit.outbox",
	"audit.read",
	// Deprecated: offers `decision.batch`. Still accepted, so existing connectors keep connecting.
	"decision.events",
	"invitation.delivery",
]);
export type Capability = z.infer<typeof Capability>;
export const ConnectorErrorCode = z.enum([
	"BAD_SIGNATURE",
	"UNKNOWN_KEY",
	"WRONG_ENVIRONMENT",
	"COMMAND_EXPIRED",
	"CLOCK_SKEW",
	"STALE",
	"DUPLICATE_MISMATCH",
	"UNSUPPORTED_COMMAND",
	"INVALID_PARAMS",
	"NOT_FOUND",
	"TENANT_NOT_ENABLED",
	"POLICY_INVALID",
	"POLICY_SOURCE_CODE",
	"GUARDRAILS_INVALID",
	"BUSY",
	"INTERNAL",
]);
export const ConnectorError = z.strictObject({
	code: ConnectorErrorCode,
	message: z.string(),
	retryable: z.boolean(),
	details: z.json().optional(),
});
/** A numbered, hashed document a connector runs or a console wants it to run. */
const DocumentState = z.strictObject({ number: Counter, hash: Hash });
export const Hello = z
	.strictObject({
		type: z.literal("hello"),
		v: z.literal(1),
		environmentId: OpaqueId,
		serviceKey: z.string().min(1),
		instanceId: OpaqueId,
		connector: z.strictObject({ name: z.string(), version: z.string() }),
		runtime: z.string(),
		capabilities: z.array(Capability),
		schema: AppSchema,
		activePolicy: DocumentState.nullable(),
		tenantRoles: z.record(OpaqueId, z.strictObject({ revision: Counter, hash: Hash })),
		/**
		 * Present, and `true`, only when `tenantRoles` was cut to keep the hello within
		 * `MAX_FRAME_BYTES`: it then lists a subset of the completed sets, in ascending tenant ID
		 * order. A tenant it leaves out may still hold its set; sending that set again is confirmed
		 * without a write.
		 */
		tenantRolesTruncated: z.literal(true).optional(),
		/**
		 * The guardrail set recorded as active, which the connector has checked it can run, with
		 * the hash it was activated under, or null when its store holds no record. A set with no
		 * policies is still a set and is reported. Sent
		 * exactly when `capabilities` has `guardrails`: a connector that does not offer guardrails
		 * leaves it out, so its hello still parses on a console that predates them.
		 */
		activeGuardrails: DocumentState.nullable().optional(),
		highestAppliedSeq: Counter,
		signingKids: z.array(z.string().min(1)).min(1).max(8),
		clock: Timestamp,
	})
	.superRefine((frame, ctx) => {
		const offered = frame.capabilities.includes("guardrails");
		if (offered === (frame.activeGuardrails !== undefined)) return;
		ctx.addIssue({
			code: "custom",
			path: ["activeGuardrails"],
			message: offered
				? "A connector that offers guardrails reports its active set, or null"
				: "Guardrails state without the guardrails capability",
		});
	});
export type Hello = z.infer<typeof Hello>;
export const HelloOk = z.strictObject({
	type: z.literal("hello.ok"),
	v: z.literal(1),
	sessionId: OpaqueId,
	// Deprecated with `decision.events`: the console accepts `decision.batch` on this connection.
	decisionEvents: z.literal(true).optional(),
	serverTime: Timestamp,
	heartbeatMs: z.literal(20000),
	primary: z.boolean(),
	desiredPolicy: DocumentState.nullable(),
	/**
	 * The guardrail set the console has published, or null when it has published none. It is not
	 * signed and changes nothing by itself: only `guardrails.activate` replaces or clears the
	 * active set, and null leaves a connector's active set in force. A console sends the field
	 * exactly in answer to a hello that advertised `guardrails`; an older connector refuses a
	 * field it does not know.
	 */
	desiredGuardrails: DocumentState.nullable().optional(),
	signingKeys: z.array(
		z.strictObject({ kid: z.string().min(1), status: z.enum(["active", "next"]) }),
	),
});
type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/**
 * Validate and snapshot a command's signed parameters in a single iterative pass: acyclic, bounded
 * by `MAX_FRAME_DEPTH` and `MAX_FRAME_NODES`, valid JSON scalars/arrays/plain-objects only, and no
 * own member named `__proto__` at any depth. Reading each array `length`, element, and object
 * property once prevents a mutating Proxy from changing shape on a second traversal.
 */
function snapshotSignedParams(
	root: unknown,
): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false } {
	const FAIL = { ok: false } as const;
	try {
		let result: JsonValue = null;
		type Frame =
			| {
					readonly value: unknown;
					readonly depth: number;
					readonly assign: (value: JsonValue) => void;
					readonly exit?: false;
			  }
			| { readonly value: object; readonly exit: true };
		const stack: Frame[] = [
			{
				value: root,
				depth: 0,
				assign: (value) => {
					result = value;
				},
			},
		];
		const active = new Set<object>();
		let nodes = 1;
		while (stack.length > 0) {
			const frame = stack.pop() as Frame;
			if (frame.exit) {
				active.delete(frame.value);
				continue;
			}
			const { value, depth, assign } = frame;
			if (value === null || typeof value === "boolean" || typeof value === "string") {
				assign(value);
				continue;
			}
			if (typeof value === "number") {
				if (!Number.isFinite(value)) return FAIL;
				assign(value);
				continue;
			}
			if (typeof value !== "object") return FAIL;
			if (depth >= MAX_FRAME_DEPTH) return FAIL;
			if (active.has(value)) return FAIL;
			if (Object.hasOwn(value, "__proto__")) return FAIL;
			active.add(value);
			stack.push({ value, exit: true });
			if (Array.isArray(value)) {
				const length = value.length;
				if (!Number.isSafeInteger(length) || length < 0 || nodes + length > MAX_FRAME_NODES)
					return FAIL;
				nodes += length;
				const copy: JsonValue[] = new Array<JsonValue>(length);
				assign(copy);
				for (let index = length - 1; index >= 0; index -= 1) {
					stack.push({
						value: value[index],
						depth: depth + 1,
						assign: (item) => {
							copy[index] = item;
						},
					});
				}
			} else {
				const proto = Object.getPrototypeOf(value) as unknown;
				if (proto !== Object.prototype && proto !== null) return FAIL;
				const keys = Object.keys(value);
				// Count both each key string and its value, matching withinJsonBounds().
				if (nodes + keys.length * 2 > MAX_FRAME_NODES) return FAIL;
				nodes += keys.length * 2;
				const copy: { [key: string]: JsonValue } = {};
				assign(copy);
				for (let index = keys.length - 1; index >= 0; index -= 1) {
					const key = keys[index] as string;
					if (key === "__proto__") return FAIL;
					stack.push({
						value: (value as Record<string, unknown>)[key],
						depth: depth + 1,
						assign: (item) => {
							copy[key] = item;
						},
					});
				}
			}
		}
		return { ok: true, value: result };
	} catch {
		return FAIL;
	}
}

/**
 * A command's signed parameters: acyclic, bounded JSON with no member named `__proto__` at any
 * depth, snapshotted in a single pass so no downstream schema re-reads a hostile or mutating input.
 * Elsewhere `__proto__` can be data: a tenant may be named so in a hello's role sets.
 */
const SignedParams = z.unknown().transform((value, ctx): JsonValue => {
	const snap = snapshotSignedParams(value);
	if (!snap.ok) {
		ctx.addIssue({
			code: "custom",
			message: "Signed parameters must be bounded, acyclic JSON with no __proto__ member",
		});
		return z.NEVER;
	}
	return snap.value;
});

export const UnsignedEnvelope = z.strictObject({
	type: z.literal("command"),
	v: z.literal(1),
	id: OpaqueId,
	commandId: OpaqueId.nullable(),
	environmentId: OpaqueId,
	seq: Counter,
	issuedAt: Timestamp,
	expiresAt: Timestamp,
	kid: z.string().min(1),
	name: CommandName,
	params: SignedParams,
});
export type UnsignedEnvelope = z.infer<typeof UnsignedEnvelope>;
/** Commands that carry no command ID. Earlier reads send null by convention and still accept one. */
const NO_COMMAND_ID: ReadonlySet<CommandName> = new Set(["audit.list"]);
export const Command = UnsignedEnvelope.extend({
	sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
}).superRefine((frame, ctx) => {
	const parsed = commandSchemas[frame.name].params.safeParse(frame.params);
	if (!parsed.success)
		for (const issue of parsed.error.issues)
			ctx.addIssue({ ...issue, path: ["params", ...issue.path] });
	if (NO_COMMAND_ID.has(frame.name) && frame.commandId !== null)
		ctx.addIssue({
			code: "custom",
			path: ["commandId"],
			message: "This read has no command ID",
		});
	if (frame.name !== "sharing.execute" && frame.seq !== 0)
		ctx.addIssue({ code: "custom", path: ["seq"], message: "Only sharing.execute has a sequence" });
});
export type Command = z.infer<typeof Command>;
export const CommandAck = z.strictObject({
	type: z.literal("command.ack"),
	v: z.literal(1),
	envelopeId: OpaqueId,
});
export const CommandResultFrame = z.discriminatedUnion("ok", [
	z.strictObject({
		type: z.literal("command.result"),
		v: z.literal(1),
		envelopeId: OpaqueId,
		ok: z.literal(true),
		result: z.json(),
	}),
	z.strictObject({
		type: z.literal("command.result"),
		v: z.literal(1),
		envelopeId: OpaqueId,
		ok: z.literal(false),
		error: ConnectorError,
	}),
]);
export const AuditBatch = z.strictObject({
	type: z.literal("audit.batch"),
	v: z.literal(1),
	batchId: OpaqueId,
	events: z.array(OutboxEvent).min(1).max(500),
	pending: Counter.nullable(),
});
export const AuditAck = z.strictObject({
	type: z.literal("audit.ack"),
	v: z.literal(1),
	batchId: OpaqueId,
});
export const AuditNack = z.strictObject({
	type: z.literal("audit.nack"),
	v: z.literal(1),
	batchId: OpaqueId,
	reason: z.enum(["not_primary", "invalid"]),
});
export const Primary = z.strictObject({
	type: z.literal("primary"),
	v: z.literal(1),
	primary: z.boolean(),
});
export const Ping = z.strictObject({ type: z.literal("ping"), v: z.literal(1), nonce: z.string() });
export const Pong = z.strictObject({ type: z.literal("pong"), v: z.literal(1), nonce: z.string() });
export const Bye = z.strictObject({ type: z.literal("bye"), v: z.literal(1), reason: z.string() });
export const SchemaFrame = z.strictObject({
	type: z.literal("schema"),
	v: z.literal(1),
	schema: AppSchema,
});
export const Frame = z.union([
	Hello,
	HelloOk,
	Command,
	CommandAck,
	CommandResultFrame,
	DecisionBatch,
	DecisionAck,
	DecisionNack,
	AuditBatch,
	AuditAck,
	AuditNack,
	Primary,
	Ping,
	Pong,
	Bye,
	SchemaFrame,
]);
export type Frame = z.infer<typeof Frame>;
const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);
const STRUCTURE = new Set(["{", "}", "[", "]", ":", ","]);

/**
 * Whether JSON text stays within `maxDepth` nesting and `maxNodes` values, counted on the text in
 * one linear pass: every container, every string (keys included) and every other scalar is one
 * node. Text that is not JSON may pass; `JSON.parse` refuses it next.
 */
export function withinJsonBounds(
	text: string,
	maxDepth: number = MAX_FRAME_DEPTH,
	maxNodes: number = MAX_FRAME_NODES,
): boolean {
	let depth = 0;
	let nodes = 0;
	let inScalar = false;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index] as string;
		if (char === '"') {
			inScalar = false;
			if (++nodes > maxNodes) return false;
			index += 1;
			while (index < text.length && text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
		} else if (char === "{" || char === "[") {
			inScalar = false;
			if (++nodes > maxNodes || ++depth > maxDepth) return false;
		} else if (char === "}" || char === "]") {
			inScalar = false;
			depth -= 1;
		} else if (STRUCTURE.has(char) || WHITESPACE.has(char)) {
			inScalar = false;
		} else if (!inScalar) {
			// The first character of a number, `true`, `false` or `null`.
			inScalar = true;
			if (++nodes > maxNodes) return false;
		}
	}
	return true;
}

/**
 * Decode and validate one text frame. The byte length, then the nesting depth and value count, are
 * bounded on the text before it is decoded, so the schemas never run over more than
 * `MAX_FRAME_NODES` values or deeper than `MAX_FRAME_DEPTH`.
 */
export function parseFrame(data: unknown): Frame {
	if (typeof data !== "string" || Buffer.byteLength(data) > MAX_FRAME_BYTES)
		throw new Error("Invalid text frame");
	if (!withinJsonBounds(data)) throw new Error("Invalid text frame");
	return Frame.parse(JSON.parse(data) as unknown);
}
