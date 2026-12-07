import { HierarchyUnavailableError } from "./hierarchy-structure.js";
/**
 * Protocol-1 command identity issuer. Field-name inspection
 * cannot prove a resolver graph-free, so the held command profile is a CAPABILITY restriction: only
 * a first-party local projection, registered by its own constructor in a module-private registry
 * of its adapter package, can issue identity for a protocol-1 hierarchy command. The descriptor is
 * immutable and carries the projection's exact fact class, source digest, fences and direct-group
 * profile. There is no caller "graph-free" flag. D registers a distinct graph-capable issuer only
 * together with its qualified Gg resolver/fence and protocol-floor-2 admission.
 */
import type { TenantPrincipal } from "./types.js";

export interface CommandLocalProjectionIssuer {
	readonly engine: "postgres" | "sqlite";
	/** The projection's private authorization-fact class (`type`). */
	readonly factType: string;
	/** The projection's captured source digest (`values.source` of every fact it issues). */
	readonly source: string;
	/** The projection's OWN fences: the only E/I functions a command uses. */
	readonly fences: {
		readonly lockEligibleSubjects: (input: never) => Promise<boolean>;
		readonly revalidateAuthorizationFacts: (input: never) => Promise<boolean | "conflict">;
	};
	/** The direct-group profile: subject types the projection treats as groups. */
	readonly groupSubjectTypes: readonly string[];
}

const DIRECT_DOMAINS = new Set(["identityProjection", "groupMembership"]);
const COUNTER = /^(0|[1-9][0-9]*)$/;

function unavailable(): never {
	throw new HierarchyUnavailableError("identity_unavailable");
}

function plainKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const own = Object.keys(value).sort();
	const wanted = [...keys].sort();
	return own.length === wanted.length && own.every((key, index) => key === wanted[index]);
}

/**
 * Accept ONLY facts this issuer emits: exactly one subject fact and exactly one matching fact per
 * reported direct group (no extras, duplicates or foreign groups), each with the exact class,
 * tenant, subject and `{ source, revision, fingerprint }` values; revision domains from the closed
 * direct set. Anything else is `identity_unavailable` before any decision or effect.
 */
export function validateProtocol1IssuerFacts(
	issuer: CommandLocalProjectionIssuer,
	tenantId: string,
	principal: TenantPrincipal,
	revisions: readonly { readonly domain: string }[],
): void {
	for (const revision of revisions) if (!DIRECT_DOMAINS.has(revision.domain)) unavailable();
	const facts = principal.authorizationFacts;
	const groups = principal.groups ?? [];
	if (!Array.isArray(facts) || facts.length !== 1 + groups.length) unavailable();
	for (const group of groups) if (!issuer.groupSubjectTypes.includes(group.type)) unavailable();
	let values: Record<string, unknown> | undefined;
	const seenGroups = new Set<string>();
	let subjectFacts = 0;
	for (const fact of facts as readonly unknown[]) {
		const record = fact as Record<string, unknown>;
		const isGroup = record !== null && typeof record === "object" && "group" in record;
		if (
			!plainKeys(
				record,
				isGroup
					? ["type", "tenantId", "subject", "values", "group"]
					: ["type", "tenantId", "subject", "values"],
			)
		)
			unavailable();
		if (record.type !== issuer.factType || record.tenantId !== tenantId) unavailable();
		const subject = record.subject;
		if (
			!plainKeys(subject, ["type", "id"]) ||
			subject.type !== principal.subject.type ||
			subject.id !== principal.subject.id
		)
			unavailable();
		const factValues = record.values;
		if (
			!plainKeys(factValues, ["source", "revision", "fingerprint"]) ||
			factValues.source !== issuer.source ||
			typeof factValues.revision !== "string" ||
			!COUNTER.test(factValues.revision) ||
			typeof factValues.fingerprint !== "string" ||
			!/^[0-9a-f]{64}$/.test(factValues.fingerprint)
		)
			unavailable();
		// Every fact of one resolution carries the SAME captured revision/fingerprint.
		if (
			values !== undefined &&
			(values.revision !== factValues.revision || values.fingerprint !== factValues.fingerprint)
		)
			unavailable();
		values = factValues;
		if (isGroup) {
			const group = record.group;
			if (!plainKeys(group, ["type", "id"])) return unavailable();
			const key = JSON.stringify([group.type, group.id]);
			if (
				seenGroups.has(key) ||
				!groups.some((candidate) => candidate.type === group.type && candidate.id === group.id)
			)
				unavailable();
			seenGroups.add(key);
		} else subjectFacts += 1;
	}
	if (subjectFacts !== 1 || seenGroups.size !== groups.length) unavailable();
}

/** Freeze a descriptor (adapter packages call this from their projection constructors). */
export function commandLocalProjectionIssuer(
	descriptor: CommandLocalProjectionIssuer,
): CommandLocalProjectionIssuer {
	return Object.freeze({
		engine: descriptor.engine,
		factType: descriptor.factType,
		source: descriptor.source,
		fences: Object.freeze({
			lockEligibleSubjects: descriptor.fences.lockEligibleSubjects,
			revalidateAuthorizationFacts: descriptor.fences.revalidateAuthorizationFacts,
		}),
		groupSubjectTypes: Object.freeze([...descriptor.groupSubjectTypes]),
	});
}
