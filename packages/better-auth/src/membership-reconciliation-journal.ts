import { types } from "node:util";
import { MAX_AUDIT_EVENT_ID_LENGTH } from "@rolebook/sharing";
import type { CapturedBinding } from "./membership-binding-config.js";
import type { PlannedFamily } from "./membership-catalog.js";
import { wellFormed, type Row } from "./membership-evidence.js";
import { actionEvidence, invitationEvidence } from "./membership-reconciliation-inventory.js";
import {
	bytes,
	decimal,
	digest,
	max,
	opaque,
	Refusal,
	requireFact,
	session,
	type Seal,
	type Session,
} from "./membership-reconciliation-layout.js";
import { withPinnedSearchPath } from "./membership-reconciliation-postgres.js";

export type JournalStatement = (sql: string, values: readonly string[]) => Promise<readonly Row[]>;
export type JournalNamespace = "mutation" | "lifecycle:delete" | "lifecycle:move";
export type JournalKind =
	| "grantRole"
	| "changeRole"
	| "revokeMember"
	| "leave"
	| "transferOwnership"
	| "issueInvitation"
	| "acceptInvitation"
	| "revokeInvitation"
	| "delete"
	| "move";
export type JournalParticipant = Readonly<{ role: string; subject: string; generation: bigint }>;
export type JournalEntry = Readonly<{
	tenantId: string;
	family: string;
	resourceId: string;
	namespace: JournalNamespace;
	kind: JournalKind;
	nativeKey: string;
	nativeFingerprint: string;
	incarnation: string;
	version: string;
	expectedRevision: string;
	resultRevision: string;
	eventId: string | null;
	actor: string;
	actorGeneration: bigint;
	subject: string;
	subjectGeneration: bigint;
	target: string;
	participants: readonly JournalParticipant[];
	/** Omitted: derived native attribution. "reconciler": verify only. Object: the reconciler's own write. */
	attribution?: Readonly<{ operationId: string; digest: string }> | "reconciler";
}>;
export type InvitationLink = Readonly<{
	tenantId: string;
	family: string;
	resourceId: string;
	incarnation: string;
	invitationId: string;
	issuer: string;
	issuerGeneration: bigint;
	recipient: string;
	recipientGeneration: bigint;
	/** The issuance action's native key. */
	issueKey: string;
}>;
export type InvitationSettlement = Readonly<{
	tenantId: string;
	family: string;
	resourceId: string;
	incarnation: string;
	invitationId: string;
	/** The settling audit event_id. */
	settledBy: string;
}>;
export interface ActionJournal {
	complete(run: JournalStatement, entry: JournalEntry): Promise<void>;
	verify(run: JournalStatement, entry: JournalEntry): Promise<void>;
	linkInvitation(run: JournalStatement, link: InvitationLink): Promise<void>;
	settleInvitation(run: JournalStatement, settlement: InvitationSettlement): Promise<void>;
}

const namespaces = ["mutation", "lifecycle:delete", "lifecycle:move"] as const;
const kinds = [
	"grantRole",
	"changeRole",
	"revokeMember",
	"leave",
	"transferOwnership",
	"issueInvitation",
	"acceptInvitation",
	"revokeInvitation",
	"delete",
	"move",
] as const;
const MAX_PARTICIPANTS = 64;
const hex64 = /^[0-9a-f]{64}$/;

function shape(): never {
	throw new TypeError("Expected a journal record");
}
function check(value: unknown): asserts value {
	if (!value) shape();
}
/** A Refusal from a value check is a programming error here, never a database fact. */
function valid(test: () => void) {
	try {
		test();
	} catch (error) {
		if (error instanceof Refusal) shape();
		throw error;
	}
}

/** A frozen copy of a plain object's own data properties, exactly `required` plus any of `optional`. */
function plain(value: unknown, required: readonly string[], optional: readonly string[] = []) {
	check(typeof value === "object" && value !== null && !types.isProxy(value));
	const proto = Object.getPrototypeOf(value);
	check(proto === Object.prototype || proto === null);
	const out: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(value)) {
		check(typeof key === "string" && (required.includes(key) || optional.includes(key)));
		const d = Object.getOwnPropertyDescriptor(value, key);
		check(d && "value" in d && d.enumerable);
		out[key] = d.value;
	}
	for (const key of required) check(Object.hasOwn(out, key));
	return out;
}
function id(value: unknown, bound: number | "invitation" = 128): string {
	valid(() => opaque(value, bound));
	return value as string;
}
function text(value: unknown): string {
	check(wellFormed(value));
	return value;
}
function revision(value: unknown): string {
	valid(() => decimal(value, true));
	return value as string;
}
function generation(value: unknown): bigint {
	check(typeof value === "bigint" && value > 0n && value <= max);
	return value;
}
function family(c: CapturedBinding, name: unknown): PlannedFamily {
	const f = c.catalog.families.find((p) => p.family === name);
	check(f);
	return f;
}
function statement(run: unknown): JournalStatement {
	check(typeof run === "function" && !types.isProxy(run));
	return run as JournalStatement;
}

type Captured = Omit<JournalEntry, "attribution"> & {
	readonly f: PlannedFamily;
	readonly attribution:
		| Readonly<{ operationId: string; digest: string }>
		| "reconciler"
		| undefined;
};

const entryKeys = [
	"tenantId",
	"family",
	"resourceId",
	"namespace",
	"kind",
	"incarnation",
	"version",
	"expectedRevision",
	"resultRevision",
	"eventId",
	"actor",
	"actorGeneration",
	"subject",
	"subjectGeneration",
	"target",
	"participants",
];

function participantsOf(value: unknown): readonly JournalParticipant[] {
	check(Array.isArray(value) && !types.isProxy(value) && value.length <= MAX_PARTICIPANTS);
	const seen = new Map<string, JournalParticipant>();
	for (let i = 0; i < value.length; i++) {
		check(Object.hasOwn(value, i));
		const p = plain(value[i], ["role", "subject", "generation"]);
		const entry = Object.freeze({
			role: text(p.role),
			subject: id(p.subject),
			generation: generation(p.generation),
		});
		const key = JSON.stringify([entry.role, entry.subject]);
		const prior = seen.get(key);
		check(!prior || prior.generation === entry.generation);
		seen.set(key, entry);
	}
	return Object.freeze(
		[...seen.values()].sort((a, b) => bytes(a.role, b.role) || bytes(a.subject, b.subject)),
	);
}

function captureEntry(c: CapturedBinding, value: unknown): Captured {
	const e = plain(value, entryKeys, ["nativeKey", "nativeFingerprint", "attribution"]);
	const f = family(c, e.family);
	const namespace = e.namespace as JournalNamespace;
	const kind = e.kind as JournalKind;
	check(namespaces.includes(namespace) && kinds.includes(kind));
	const expected = revision(e.expectedRevision);
	const result = revision(e.resultRevision);
	const eventId = e.eventId === null ? null : id(e.eventId, MAX_AUDIT_EVENT_ID_LENGTH);
	const before = BigInt(expected);
	const after = BigInt(result);
	const next = before < max && after === before + 1n;
	// The action CHECK constraint and the inventory's receipt predicates, before any SQL.
	check(
		namespace === "mutation"
			? kind !== "delete" &&
					kind !== "move" &&
					(eventId === null ? kind === "transferOwnership" && after === before : next)
			: namespace === "lifecycle:delete"
				? kind === "delete" && eventId !== null && after === before
				: kind === "move" && eventId !== null && next,
	);
	let attribution: Captured["attribution"];
	if (e.attribution === "reconciler") attribution = "reconciler";
	else if (e.attribution !== undefined) {
		const a = plain(e.attribution, ["operationId", "digest"]);
		check(typeof a.digest === "string" && hex64.test(a.digest));
		attribution = Object.freeze({ operationId: id(a.operationId), digest: a.digest });
	}
	const captured = {
		f,
		tenantId: id(e.tenantId),
		family: f.family,
		resourceId: id(e.resourceId),
		namespace,
		kind,
		incarnation: id(e.incarnation),
		version: text(e.version),
		expectedRevision: expected,
		resultRevision: result,
		eventId,
		actor: id(e.actor),
		actorGeneration: generation(e.actorGeneration),
		subject: id(e.subject),
		subjectGeneration: generation(e.subjectGeneration),
		target: id(e.target),
		participants: participantsOf(e.participants),
		attribution,
		nativeKey: "",
		nativeFingerprint: "",
	};
	// E1: a keyless effect can never be journaled verifiably.
	const { nativeKey, nativeFingerprint } = e;
	requireFact(
		typeof nativeKey === "string" &&
			nativeKey.length > 0 &&
			typeof nativeFingerprint === "string" &&
			nativeFingerprint.length > 0,
	);
	captured.nativeKey = text(nativeKey);
	captured.nativeFingerprint = text(nativeFingerprint);
	return Object.freeze(captured);
}

const actionColumns = [
	"tenant_id",
	"family",
	"resource_id",
	"namespace",
	"native_key",
	"operation_id",
	"digest",
	"actor",
	"actor_generation",
	"subject_id",
	"subject_generation",
	"incarnation",
	"version",
	"expected_revision",
	"kind",
	"target",
	"state",
	"result_revision",
	"event_id",
	"native_fingerprint",
] as const;
const numeric = new Set(["actor_generation", "subject_generation", "expected_revision"]);

function stored(c: CapturedBinding, seal: Seal, e: Captured) {
	let operationId: string;
	let hash: string;
	if (e.attribution === undefined) {
		operationId = `native_${digest("native-operation", [c.deploymentId, seal.epoch, e.tenantId, e.family, e.resourceId, e.namespace, e.nativeKey])}`;
		hash = digest("journal", [
			c.deploymentId,
			e.tenantId,
			e.family,
			e.resourceId,
			e.namespace,
			e.nativeKey,
			e.nativeFingerprint,
			e.kind,
			e.target,
			e.incarnation,
			e.expectedRevision,
			...e.participants.flatMap((p) => [p.role, p.subject, String(p.generation)]),
		]);
	} else if (e.attribution === "reconciler") {
		operationId = "";
		hash = "";
	} else {
		operationId = e.attribution.operationId;
		hash = e.attribution.digest;
	}
	return {
		tenant_id: e.tenantId,
		family: e.family,
		resource_id: e.resourceId,
		namespace: e.namespace,
		native_key: e.nativeKey,
		operation_id: operationId,
		digest: hash,
		actor: e.actor,
		actor_generation: String(e.actorGeneration),
		subject_id: e.subject,
		subject_generation: String(e.subjectGeneration),
		incarnation: e.incarnation,
		version: e.version,
		expected_revision: e.expectedRevision,
		kind: e.kind,
		target: e.target,
		state: "committed",
		result_revision: e.resultRevision,
		event_id: e.eventId,
		native_fingerprint: e.nativeFingerprint,
	} satisfies Record<(typeof actionColumns)[number], string | null>;
}
type Stored = ReturnType<typeof stored>;

async function read(s: Session, row: Stored, unique: boolean) {
	const fields = s.textColumns(
		actionColumns.filter((k) => !numeric.has(k) && k !== "result_revision" && k !== "event_id"),
		["result_revision", "event_id"],
	);
	const casts = [...numeric].map((k) => `CAST(${k} AS text) AS ${k}`).join(",");
	const pk = "tenant_id=? AND family=? AND resource_id=? AND namespace=? AND native_key=?";
	const second =
		"tenant_id=? AND operation_id=? AND family=? AND resource_id=? AND incarnation=? AND kind=? AND target=? AND expected_revision=?";
	return fields.query(
		`SELECT ${fields.sql},${casts} FROM ${s.rec.action} WHERE (${pk})${unique ? ` OR (${second})` : ""} LIMIT 3`,
		[
			row.tenant_id,
			row.family,
			row.resource_id,
			row.namespace,
			row.native_key,
			...(unique
				? [
						row.tenant_id,
						row.operation_id,
						row.family,
						row.resource_id,
						row.incarnation,
						row.kind,
						row.target,
						row.expected_revision,
					]
				: []),
		],
	);
}

function same(found: Row, row: Stored, skip: readonly string[] = []) {
	return actionColumns.every((k) => skip.includes(k) || found[k] === row[k]);
}

const linkColumns = [
	"tenant_id",
	"family",
	"resource_id",
	"incarnation",
	"invitation_id",
	"issuer",
	"issuer_generation",
	"recipient",
	"recipient_generation",
	"issue_key",
] as const;

async function readLink(s: Session, key: readonly string[]) {
	const fields = s.textColumns(
		[
			"tenant_id",
			"family",
			"resource_id",
			"incarnation",
			"invitation_id",
			"issuer",
			"recipient",
			"issue_key",
		],
		["settlement"],
	);
	return fields.query(
		`SELECT ${fields.sql},CAST(issuer_generation AS text) AS issuer_generation,CAST(recipient_generation AS text) AS recipient_generation FROM ${s.rec.invitation} WHERE tenant_id=? AND family=? AND resource_id=? AND incarnation=? AND invitation_id=?`,
		key,
	);
}

/**
 * The one writer of the action and invitation journal. Every write runs in the caller's
 * transaction, after its native effects, and proves itself with the inventory's own predicates
 * before returning, so no row reaches a commit that a later discover would reject.
 */
export function createActionJournal(c: CapturedBinding, seal: Seal): ActionJournal {
	check(
		typeof seal === "object" &&
			seal !== null &&
			!types.isProxy(seal) &&
			Object.isFrozen(seal) &&
			typeof seal.epoch === "string",
	);
	const epoch = seal.epoch;
	const pinnedSeal = Object.freeze({ ...seal, epoch });
	const within = <T>(run: unknown, work: (s: Session) => Promise<T>) => {
		const s = session(c, statement(run));
		return withPinnedSearchPath(s, () => work(s), false);
	};
	return Object.freeze({
		async complete(run: JournalStatement, entry: JournalEntry) {
			const e = captureEntry(c, entry);
			check(e.attribution !== "reconciler");
			const row = stored(c, pinnedSeal, e);
			await within(run, async (s) => {
				const { q, rec } = s;
				for (const [subject, g] of [
					[e.actor, e.actorGeneration],
					[e.subject, e.subjectGeneration],
				] as const)
					requireFact(
						(
							await q(
								`SELECT 1 FROM ${rec.history} WHERE tenant_id=? AND subject_id=? AND generation=? AND phase='admit' LIMIT 1`,
								[e.tenantId, subject, String(g)],
							)
						).length,
					);
				let existing = await read(s, row, true);
				if (!existing.length) {
					const values = actionColumns
						.filter((k) => k !== "state")
						.map((k) => row[k as Exclude<keyof Stored, "state">] ?? "");
					const inserted = await q(
						`INSERT INTO ${rec.action} VALUES (?,?,?,?,?,?,?,?,CAST(? AS bigint),?,CAST(? AS bigint),?,?,CAST(? AS bigint),?,?,'committed',?,NULLIF(?,''),?) ON CONFLICT DO NOTHING RETURNING 1`,
						values,
					);
					if (inserted.length !== 1) existing = await read(s, row, true);
				}
				if (existing.length) {
					const [found] = existing;
					requireFact(existing.length === 1 && found && same(found, row), "conflict");
				}
				await actionEvidence(s, e.f, [e.tenantId, e.family], {
					resourceId: e.resourceId,
					nativeKey: e.nativeKey,
				});
			});
		},
		async verify(run: JournalStatement, entry: JournalEntry) {
			const e = captureEntry(c, entry);
			const row = stored(c, pinnedSeal, e);
			await within(run, async (s) => {
				const [found, extra] = await read(s, row, false);
				requireFact(found && !extra);
				if (e.attribution === "reconciler") {
					const op = found.operation_id;
					requireFact(
						typeof op === "string" &&
							!op.startsWith("native_") &&
							typeof found.digest === "string" &&
							hex64.test(found.digest),
						"conflict",
					);
					requireFact(same(found, row, ["operation_id", "digest"]), "conflict");
				} else requireFact(same(found, row), "conflict");
			});
		},
		async linkInvitation(run: JournalStatement, value: InvitationLink) {
			const l = plain(value, [
				"tenantId",
				"family",
				"resourceId",
				"incarnation",
				"invitationId",
				"issuer",
				"issuerGeneration",
				"recipient",
				"recipientGeneration",
				"issueKey",
			]);
			const f = family(c, l.family);
			const row = {
				tenant_id: id(l.tenantId),
				family: f.family,
				resource_id: id(l.resourceId),
				incarnation: id(l.incarnation),
				invitation_id: id(l.invitationId, "invitation"),
				issuer: id(l.issuer),
				issuer_generation: String(generation(l.issuerGeneration)),
				recipient: id(l.recipient),
				recipient_generation: String(generation(l.recipientGeneration)),
				issue_key: text(l.issueKey),
			} satisfies Record<(typeof linkColumns)[number], string>;
			const key = [row.tenant_id, row.family, row.resource_id, row.incarnation, row.invitation_id];
			await within(run, async (s) => {
				let existing = await readLink(s, key);
				if (!existing.length) {
					const inserted = await s.q(
						`INSERT INTO ${s.rec.invitation} VALUES (?,?,?,?,?,?,CAST(? AS bigint),?,CAST(? AS bigint),?,NULL) ON CONFLICT DO NOTHING RETURNING 1`,
						linkColumns.map((k) => row[k]),
					);
					if (inserted.length !== 1) existing = await readLink(s, key);
				}
				const [found] = existing;
				if (found)
					requireFact(
						linkColumns.every((k) => found[k] === row[k]),
						"conflict",
					);
				await invitationEvidence(s, f, [row.tenant_id, row.family], {
					resourceId: row.resource_id,
					incarnation: row.incarnation,
					invitationId: row.invitation_id,
				});
			});
		},
		async settleInvitation(run: JournalStatement, value: InvitationSettlement) {
			const v = plain(value, [
				"tenantId",
				"family",
				"resourceId",
				"incarnation",
				"invitationId",
				"settledBy",
			]);
			const f = family(c, v.family);
			const key = [
				id(v.tenantId),
				f.family,
				id(v.resourceId),
				id(v.incarnation),
				id(v.invitationId, "invitation"),
			];
			const settledBy = id(v.settledBy, MAX_AUDIT_EVENT_ID_LENGTH);
			await within(run, async (s) => {
				const updated = await s.q(
					`UPDATE ${s.rec.invitation} SET settlement=? WHERE tenant_id=? AND family=? AND resource_id=? AND incarnation=? AND invitation_id=? AND settlement IS NULL RETURNING 1`,
					[settledBy, ...key],
				);
				if (updated.length !== 1) {
					const [found] = await readLink(s, key);
					requireFact(found);
					requireFact(found.settlement === settledBy, "conflict");
				}
				await invitationEvidence(s, f, [key[0] as string, f.family], {
					resourceId: key[2] as string,
					incarnation: key[3] as string,
					invitationId: key[4] as string,
				});
			});
		},
	});
}
