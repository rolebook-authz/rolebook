import { types } from "node:util";
import { wellFormed } from "./membership-evidence.js";
import { digest, max, opaque, requireFact } from "./membership-reconciliation-layout.js";
import type { ReconcileRequest, VerifiedRemovalAuthority } from "./membership-reconciliation.js";

export type Phase = "start" | "step" | "finish";
export type Mandate = Readonly<
	Omit<ReconcileRequest, "authority"> & {
		phase: Phase;
		actor: string;
		actorGeneration: bigint;
		proof: string;
		oldM: string | null;
		oldU: string | null;
		permanent: boolean;
		sessionsInvalidated: boolean;
	}
>;
const issuers = new WeakMap<object, WeakMap<object, Mandate>>();
const keys = [
	"tenantId",
	"subjectId",
	"operationId",
	"expectedGeneration",
	"intent",
	"nextM",
	"nextU",
	"authority",
];

function record(input: unknown, fields: string[]) {
	requireFact(
		input &&
			typeof input === "object" &&
			!types.isProxy(input) &&
			(Object.getPrototypeOf(input) === Object.prototype ||
				Object.getPrototypeOf(input) === null) &&
			Reflect.ownKeys(input).length === fields.length,
		"invalid_authority",
	);
	const data: Record<string, unknown> = Object.create(null);
	for (const key of fields) {
		const d = Object.getOwnPropertyDescriptor(input, key);
		requireFact(d && "value" in d, "invalid_authority");
		data[key] = d.value;
	}
	return Object.freeze(data);
}
function successor(m: Pick<Mandate, "intent" | "nextM" | "nextU">) {
	requireFact(["remove", "replace", "rejoin"].includes(m.intent), "invalid_authority");
	for (const value of [m.nextM, m.nextU])
		requireFact(
			value === null ||
				(wellFormed(value) &&
					!value.includes("\0") &&
					!value.startsWith("\uFEFF") &&
					Buffer.byteLength(value) <= 4096),
			"invalid_authority",
		);
	requireFact(
		(m.intent === "remove") === (m.nextM === null && m.nextU === null),
		"invalid_authority",
	);
}
function generation(value: unknown) {
	requireFact(typeof value === "bigint" && value > 0n && value <= max, "invalid_authority");
}

// The trusted host retains this object. Only the opaque, revocable receipts cross the
// command boundary. A second host, even for the same deployment, has a disjoint issuer.
export function removalIssuer(deployment: string, epoch: string) {
	opaque(deployment);
	opaque(epoch);
	const issued = new WeakMap<object, Mandate>();
	const issuer = Object.freeze({
		deployment,
		epoch,
		issue(input: Mandate): VerifiedRemovalAuthority {
			const m = record(input, [
				...keys.slice(0, -1),
				"phase",
				"actor",
				"actorGeneration",
				"proof",
				"oldM",
				"oldU",
				"permanent",
				"sessionsInvalidated",
			]) as Mandate;
			successor(m);
			opaque(m.actor);
			opaque(m.proof);
			generation(m.actorGeneration);
			requireFact(
				typeof m.permanent === "boolean" &&
					typeof m.sessionsInvalidated === "boolean" &&
					(m.oldM === null || wellFormed(m.oldM)) &&
					(m.oldU === null || wellFormed(m.oldU)),
				"invalid_authority",
			);
			const token = Object.freeze(Object.create(null)) as VerifiedRemovalAuthority;
			issued.set(token, m);
			return token;
		},
		revoke(token: VerifiedRemovalAuthority) {
			issued.delete(token);
		},
	});
	issuers.set(issuer, issued);
	return issuer;
}
export type Issuer = ReturnType<typeof removalIssuer>;
export function captureRequest(input: ReconcileRequest) {
	const request = record(input, keys) as ReconcileRequest;
	opaque(request.tenantId);
	opaque(request.subjectId);
	opaque(request.operationId);
	generation(request.expectedGeneration);
	successor(request);
	return request;
}
export function authenticate(
	issuer: Issuer,
	deployment: string,
	epoch: string,
	r: ReconcileRequest,
	phase: Phase,
) {
	const m = issuers.get(issuer)?.get(r.authority);
	requireFact(
		m &&
			issuer.deployment === deployment &&
			issuer.epoch === epoch &&
			m.phase === phase &&
			m.tenantId === r.tenantId &&
			m.subjectId === r.subjectId &&
			m.expectedGeneration === r.expectedGeneration &&
			m.operationId === r.operationId &&
			m.intent === r.intent &&
			m.nextM === r.nextM &&
			m.nextU === r.nextU &&
			(r.intent !== "remove" || m.permanent),
		"invalid_authority",
	);
	return m;
}
export function fingerprint(m: Mandate) {
	return digest("proposal", [
		m.tenantId,
		m.subjectId,
		String(m.expectedGeneration),
		m.operationId,
		m.intent,
		m.oldM,
		m.oldU,
		m.nextM,
		m.nextU,
		m.proof,
	]);
}

// A retry key lives in the original native namespace. Generation, intent, actor and
// incarnation belong in the comparison, never in the lookup of a supplied logical key.
export function intentDigest(
	scope: readonly string[],
	vector: readonly (readonly [string, bigint])[],
) {
	const fields = [...scope];
	for (const [id, g] of vector) {
		opaque(id);
		generation(g);
		fields.push(id, g.toString());
	}
	return digest("intent", fields);
}
