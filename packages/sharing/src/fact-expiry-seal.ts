import type { TenantPrincipal, TransactionalAuthorizationFact } from "./types.js";

/**
 * The expiry observations authorization made of one principal's fact
 * OBJECTS, captured synchronously at the start of the turn that authorizes
 * them and keyed by the original object: the fact objects themselves still
 * travel unchanged to the adapter for transaction-local revalidation, but
 * every decision in the turn — expiry presence and validation, permission
 * binding, delegation, and the authorization-time fence — judges this one
 * detached value, so no later re-read, in-place extension, or removal of
 * `expiresAt` can split the decision from the fence it relied on. A present
 * entry whose observation is `undefined` is an explicit no-expiry
 * observation; a fact object with NO entry was never observed by the
 * authorizing party and is refused when it is later selected as required.
 * Values are kept raw (`unknown`) and judged exactly as a live read would
 * be. Two parties (an invitation acceptor and its creator) may observe the
 * same object in different turns with different ends, so captures merge by
 * appending observations — never by overwriting one party's end with the
 * other's.
 */
export type FactExpiryObservations = ReadonlyMap<
	TransactionalAuthorizationFact,
	readonly unknown[]
>;

/**
 * One party's single observation of each fact object's raw `expiresAt`,
 * keyed by the ORIGINAL fact object. Presence distinguishes an observed
 * `undefined` (explicit no-expiry) from a fact the party never observed.
 */
export type FactExpiryLookup = ReadonlyMap<TransactionalAuthorizationFact, unknown>;

/**
 * One authorizing party's one observation turn, made explicit: the
 * identity-keyed ends this party has observed in this turn. Every
 * principal wrapper sealed FOR this observation — the presented
 * principal, a distinct effective (inherited-evidence) principal, a
 * qualified wrapper, or a decision/capture wrapper carried from one of
 * them — shares this store, so a fact OBJECT appearing under several of
 * those wrappers is read exactly once for the party and turn, while a
 * fact unique to one wrapper is read once when that wrapper seals. A
 * different party (actor versus invitation creator) or a different turn
 * (preview opening versus closing) always takes a fresh observation and
 * therefore reads the same object again, independently. This is an
 * internal helper invariant of the sealing turn, not a public guarantee
 * about how often a provider's `expiresAt` getter may run across a whole
 * command: identity validation before the seal and the stricter
 * transaction/commit-time checks after it remain separate reads by
 * design, and they can only tighten, never relax, a sealed end.
 */
export interface FactExpiryObservation {
	/** Ends observed in this turn, by original fact identity. Internal to the seal helpers. */
	readonly ends: Map<TransactionalAuthorizationFact, unknown>;
}

/** Begin one party's one fact-expiry observation turn. */
export function createFactExpiryObservation(): FactExpiryObservation {
	return Object.freeze({ ends: new Map<TransactionalAuthorizationFact, unknown>() });
}

/** One principal sealed by `sealPrincipalFactExpiries`. */
export interface SealedFactPrincipal {
	/**
	 * The principal view decisions judge: a shallow wrapper whose subject,
	 * groups, assignments and fact OBJECTS are the originals (never cloned,
	 * flattened or re-created from their descriptors, so class-instance
	 * facts keep their identity and their getters keep their original
	 * receiver), with only the fact LIST snapshotted and frozen, so later
	 * array mutation cannot add, remove, or swap a fact. Each fact's
	 * expiry is judged from `lookup`, never by reading the original
	 * object's `expiresAt` again.
	 */
	readonly principal: TenantPrincipal;
	/** This wrapper's facts' ends, from the one observation in `observation`. */
	readonly lookup: FactExpiryLookup;
	/** The same observations in the multi-party fence shape. */
	readonly observations: FactExpiryObservations;
	/** The explicit party/turn observation this seal belongs to. */
	readonly observation: FactExpiryObservation;
}

/** The seal lookup carried by each sealed or seal-derived principal wrapper. */
const principalLookups = new WeakMap<object, FactExpiryLookup>();
/** The observation each sealed or seal-derived principal wrapper belongs to. */
const principalObservations = new WeakMap<object, FactExpiryObservation>();
/** Sealed wrappers to their seal, so re-sealing one for the SAME observation never re-reads an end. */
const principalSeals = new WeakMap<object, SealedFactPrincipal>();

const EMPTY_OBSERVATIONS: FactExpiryObservations = new Map();

/** The lookup in fence shape: one retained observation per fact object. */
function toObservations(lookup: FactExpiryLookup): FactExpiryObservations {
	if (lookup.size === 0) return EMPTY_OBSERVATIONS;
	const observations = new Map<TransactionalAuthorizationFact, readonly unknown[]>();
	for (const [fact, end] of lookup) observations.set(fact, Object.freeze([end]));
	return observations;
}

/** Register `lookup` on a principal wrapper and answer the wrapper. */
export function withFactExpiryLookup<T extends TenantPrincipal>(
	principal: T,
	lookup: FactExpiryLookup,
): T {
	principalLookups.set(principal, lookup);
	return principal;
}

/**
 * Carry `source`'s seal lookup and observation, when it has them, onto a
 * wrapper created FROM it for the same party and observation — the
 * decision and capture wrappers the execute and preview turns derive from
 * a sealed principal. The lookup is keyed by original fact identity, so
 * it stays correct however the wrapper re-lists those same objects, and
 * the carried observation means sealing the carried wrapper later in the
 * same turn still observes each shared fact object only once.
 */
export function carryFactExpiryLookup<T extends TenantPrincipal>(
	source: TenantPrincipal,
	wrapper: T,
): T {
	if (wrapper === (source as TenantPrincipal)) return wrapper;
	const lookup = principalLookups.get(source);
	if (lookup !== undefined) principalLookups.set(wrapper, lookup);
	const observation = principalObservations.get(source);
	if (observation !== undefined) principalObservations.set(wrapper, observation);
	return wrapper;
}

/**
 * Seal one principal's fact list for a single authorization observation:
 * snapshot the list itself into a detached frozen wrapper — even when
 * the principal carries no fact list at all, in which case the wrapper's
 * list is empty and stays empty whatever its provider later adds to the
 * original (the NEXT observation of that original sees the added fact,
 * because nothing is ever registered on the provider-owned principal
 * itself) — then take each original fact object's observable `expiresAt`
 * from `observation`, reading it exactly once per fact identity per
 * observation and keeping it raw, honoured whatever the fact's
 * descriptors do afterwards (a getter that deletes its own descriptor as
 * it answers included). Distinct wrappers sealed for the same explicit
 * observation (presented, effective, qualified, carried) each retain
 * their own frozen list and lookup, but share the one read of a shared
 * fact object; facts unique to one wrapper are read when it seals. With
 * no observation supplied, a wrapper this function already sealed — or
 * one carrying a seal lookup from it — keeps its own observation, and
 * any other principal starts a fresh one. Actor and invitation creator,
 * and preview opening and closing, always pass distinct observations, so
 * their reads of a shared object stay independent.
 */
export function sealPrincipalFactExpiries(
	principal: TenantPrincipal,
	observation?: FactExpiryObservation,
): SealedFactPrincipal {
	const sealed = principalSeals.get(principal);
	if (sealed && (observation === undefined || observation === sealed.observation)) return sealed;
	const resolved =
		observation ?? principalObservations.get(principal) ?? createFactExpiryObservation();
	if (observation === undefined) {
		// A carried wrapper's lookup is this same observation's evidence for
		// the facts it lists; adopt any end the store does not yet hold
		// instead of reading the original object again.
		const carried = principalLookups.get(principal);
		if (carried) {
			for (const [fact, end] of carried) if (!resolved.ends.has(fact)) resolved.ends.set(fact, end);
		}
	}
	const list = [...(principal.authorizationFacts ?? [])];
	const lookup = new Map<TransactionalAuthorizationFact, unknown>();
	for (const fact of list) {
		if (lookup.has(fact)) continue;
		if (!resolved.ends.has(fact)) resolved.ends.set(fact, fact.expiresAt as unknown);
		lookup.set(fact, resolved.ends.get(fact));
	}
	const wrapper = Object.freeze({
		...principal,
		authorizationFacts: Object.freeze(list),
	});
	const seal: SealedFactPrincipal = Object.freeze({
		principal: withFactExpiryLookup(wrapper, lookup),
		lookup,
		observations: toObservations(lookup),
		observation: resolved,
	});
	principalObservations.set(wrapper, resolved);
	principalSeals.set(wrapper, seal);
	return seal;
}

/**
 * Each fact's expiry end as the current judgment must see it, in list
 * order: from the principal's seal lookup when it carries one (never
 * reading an original fact's `expiresAt`), else read live — once per
 * distinct fact object within this call, duplicates sharing the one
 * observation. `undefined` (the answer, distinct from an observed
 * `undefined` END inside the list) means the principal carries a seal
 * lookup but one of its facts has no observation in it: a missing
 * required observation, which every caller refuses.
 */
export function observedFactExpiries(principal: TenantPrincipal): readonly unknown[] | undefined {
	const facts = principal.authorizationFacts ?? [];
	const lookup = principalLookups.get(principal);
	if (lookup !== undefined) {
		const ends: unknown[] = [];
		for (const fact of facts) {
			if (!lookup.has(fact)) return undefined;
			ends.push(lookup.get(fact));
		}
		return Object.freeze(ends);
	}
	const seen = new Map<TransactionalAuthorizationFact, unknown>();
	return Object.freeze(
		facts.map((fact) => {
			if (!seen.has(fact)) seen.set(fact, fact.expiresAt as unknown);
			return seen.get(fact);
		}),
	);
}

/**
 * Merge parties' observations by appending, so when two authorizing
 * parties observed the same fact object — or one party's effective and
 * presented principals carry it — each observation is retained and judged.
 */
export function mergeFactExpiryObservations(
	...captures: readonly (FactExpiryObservations | undefined)[]
): FactExpiryObservations {
	const merged = new Map<TransactionalAuthorizationFact, unknown[]>();
	for (const capture of captures) {
		if (!capture) continue;
		for (const [fact, ends] of capture) {
			const seen = merged.get(fact);
			if (seen) seen.push(...ends);
			else merged.set(fact, [...ends]);
		}
	}
	return merged;
}
