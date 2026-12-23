import { randomBytes } from "node:crypto";
/* global process */
// Which files belong to which experiment, who may write them, and what counts as independent.
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { canonical, digest, fixtureJson, methodOf, readJson, readText, ROOT } from "./pins.mjs";
import {
	hostProblems,
	identityDifferences,
	measuredValues,
	originalPayload,
	parseResult,
	RUNTIMES,
	serializeResult,
	time,
	validateResult,
	wasIdle,
} from "./results.mjs";

export const RESULTS = `${ROOT}results/`;
const REGISTRY = "replications.json";
/** Names that would read like a session, a runtime or the first experiment in a report. */
const RESERVED = [
	"confirm",
	"first",
	"originals",
	"replications",
	"results",
	"s1",
	"s2",
	"summary",
];

/** Everything that decides a verdict. `pins` must have been verified. */
export const openStore = (pins) => ({
	results: RESULTS,
	plan: readJson(`${ROOT}plan.json`),
	cases: fixtureJson("cases.json"),
	cedar: pins.cedarWasm.version,
	method: methodOf(pins),
	originals: readJson(`${RESULTS}originals.json`).files,
});

/** One session of one runtime, as the registry and the file names spell it. */
const receiptName = (session, runtime) => `${session}-${runtime}`;
const fileName = (session, runtime) => `${receiptName(session, runtime)}.jsonl`;
const sessionNames = (plan) => [...plan.sessions, plan.confirmation];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const labelOf = (replication, name) =>
	replication === undefined ? `results/${name}` : `results/${replication}/${name}`;

export function checkName(replication) {
	if (!/^[a-z][a-z0-9-]{0,63}$/.test(replication))
		throw new Error(
			"--replication needs a name of up to 64 lowercase letters, digits and hyphens that starts with a letter",
		);
	if ([...RESERVED, ...RUNTIMES].includes(replication))
		throw new Error(`${replication} is a reserved name`);
	return replication;
}

/** The directory of one experiment: a real directory in its expected place, never a link. */
function directoryOf(replication, { results }) {
	const directory = replication === undefined ? results : `${results}${replication}/`;
	const expected = replication === undefined ? directory : join(realpathSync(results), replication);
	// Without the trailing slash, which would make lstat follow a link.
	if (!lstatSync(directory.slice(0, -1)).isDirectory())
		throw new Error(`${directory} is not a real directory`);
	if (replication !== undefined && realpathSync(directory) !== expected)
		throw new Error(`${directory} does not resolve to its place inside results/`);
	return directory;
}

/** All replication directories, in order. Throws on anything in `results/` that is ambiguous. */
export function replications(store) {
	const names = [];
	for (const entry of readdirSync(directoryOf(undefined, store), { withFileTypes: true })) {
		if (entry.isSymbolicLink()) throw new Error(`results/${entry.name} is a symbolic link`);
		if (!entry.isDirectory()) continue;
		try {
			checkName(entry.name);
		} catch {
			throw new Error(`results/${entry.name}/ is not a valid replication name`);
		}
		directoryOf(entry.name, store);
		names.push(entry.name);
	}
	return names.sort();
}

/** Throws unless every receipt names a session and holds a claim time and a digest or null. */
function checkReceipts(receipts, owner, plan) {
	const known = sessionNames(plan).flatMap((session) =>
		RUNTIMES.map((runtime) => receiptName(session, runtime)),
	);
	const valid = ([name, receipt]) =>
		known.includes(name) &&
		isObject(receipt) &&
		typeof receipt.claimed === "string" &&
		Date.parse(receipt.claimed) > 0 &&
		(receipt.sha256 === null ||
			(typeof receipt.sha256 === "string" && /^[0-9a-f]{64}$/.test(receipt.sha256)));
	if (!(isObject(receipts) && Object.entries(receipts).every(valid)))
		throw new Error(`results/${REGISTRY}: the session receipts of ${owner} are malformed`);
}

/**
 * The tracked list of every replication that was started and of every session that was claimed.
 * `first` holds the receipts of the first experiment, whose original sessions have none.
 */
export function readRegistry({ results, plan }) {
	const file = `${results}${REGISTRY}`;
	if (!lstatSync(file).isFile()) throw new Error(`results/${REGISTRY} is not a regular file`);
	const content = readJson(file);
	// A list would accept a named entry and lose it when it is written.
	if (!(isObject(content) && isObject(content.replications)))
		throw new Error(`results/${REGISTRY}: replications is not an object`);
	checkReceipts(content.first, "the first experiment", plan);
	for (const [name, entry] of Object.entries(content.replications)) {
		checkName(name);
		if (!(
			isObject(entry) &&
			typeof entry.registered === "string" &&
			Date.parse(entry.registered) > 0 &&
			typeof entry.rolebookSourceTree === "string" &&
			entry.rolebookSourceTree.length > 0 &&
			isObject(entry.method)
		))
			throw new Error(`results/${REGISTRY}: the entry of ${name} is incomplete`);
		checkReceipts(entry.sessions, name, plan);
	}
	return { first: content.first, replications: new Map(Object.entries(content.replications)) };
}
const receiptsOf = (replication, { first, replications: entries }) =>
	replication === undefined ? first : (entries.get(replication)?.sessions ?? {});

/** The lock is the next version of the file itself, so two updates cannot lose each other. */
function updateRegistry(store, change) {
	const file = `${store.results}${REGISTRY}`;
	const lock = `${file}.lock`;
	let descriptor;
	try {
		descriptor = openSync(lock, "wx");
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		throw new Error(`results/${REGISTRY}.lock exists. Remove it by hand if no session is running`, {
			cause: error,
		});
	}
	try {
		readRegistry(store);
		const content = readJson(file);
		change(content);
		writeFileSync(descriptor, `${JSON.stringify(content, null, "\t")}\n`);
		renameSync(lock, file);
	} catch (error) {
		rmSync(lock, { force: true });
		throw error;
	} finally {
		closeSync(descriptor);
	}
}

/** Sessions must be separate runs of one build on one host, and the confirmation comes last. */
function setProblems(sessions, plan) {
	const problems = [];
	const byTime = Object.values(sessions).sort(
		(left, right) => time(left.result.host.started) - time(right.result.host.started),
	);
	for (const [index, { name, session, samples, result }] of byTime.entries()) {
		const copy = byTime.slice(0, index).find((each) => each.samples === samples);
		if (copy) problems.push(`${name} holds the same samples as ${copy.name}`);
		const previous = byTime[index - 1];
		if (previous && time(result.host.started) < time(previous.result.host.finished))
			problems.push(`${name} overlaps ${previous.name}`);
		const next = byTime[index + 1];
		if (session === plan.confirmation && next)
			problems.push(`${name} was recorded before ${next.name}`);
	}
	const different = new Set(
		byTime.slice(1).flatMap(({ result }, index) =>
			// Every earlier session, because the first ones may lack the newer digests.
			byTime
				.slice(0, index + 1)
				.flatMap((each) => identityDifferences(each.result.environment, result.environment)),
		),
	);
	problems.push(...[...different].map((key) => `the sessions differ in ${key}`));
	return problems;
}

/** Sample files, links and directories that are not the one file of a session. */
function strayProblems(entries, replication, plan) {
	const expected = sessionNames(plan).flatMap((session) =>
		RUNTIMES.map((runtime) => fileName(session, runtime)),
	);
	return entries.flatMap((entry) => {
		const { name } = entry;
		if (entry.isSymbolicLink()) return [`${name} is a symbolic link`];
		if (entry.isDirectory())
			return replication === undefined ? [] : [`${name}/ is a directory inside a replication`];
		if (!name.toLowerCase().endsWith(".jsonl") || expected.includes(name)) return [];
		return [`${name}: an experiment has one file for each session and runtime`];
	});
}

/**
 * Reads and checks one runtime of one experiment: exactly one s1, one s2 and at most one
 * confirmation. The recorded files of the first experiment must be the ones in `originals.json`, and
 * every other file must be the one its receipt in the registry was completed with.
 */
export function readEvidence(runtime, replication, store, registry = readRegistry(store)) {
	const { plan, cases, cedar, method } = store;
	const originals = replication === undefined ? store.originals : {};
	// A registered replication can have lost its whole directory. Its receipts are still checked.
	const exists = replication === undefined || replications(store).includes(replication);
	const directory = exists ? directoryOf(replication, store) : undefined;
	const entries = exists ? readdirSync(directory, { withFileTypes: true }) : [];
	const files = entries.filter((entry) => entry.isFile()).map(({ name }) => name);
	const problems = strayProblems(entries, replication, plan).sort();
	const entry = registry.replications.get(replication);
	const receipts = receiptsOf(replication, registry);
	const registered = replication === undefined || entry !== undefined;
	if (!registered) problems.push(`results/${replication}/ is not registered in ${REGISTRY}`);
	const sessions = {};
	for (const session of sessionNames(plan)) {
		const name = fileName(session, runtime);
		const original = originals[receiptName(session, runtime)]?.payloadSha256;
		const receipt = receipts[receiptName(session, runtime)];
		if (!files.includes(name)) {
			if (original) problems.push(`${name}: the original evidence is missing`);
			if (receipt) problems.push(`${name}: the session was claimed, and its file is missing`);
			continue;
		}
		const unusable = (reason) => {
			problems.push(`${name}: ${reason}`);
			sessions[session] = { name, session, idle: false, valid: false };
		};
		const text = readText(`${directory}${name}`);
		if (text === "") {
			unusable(
				receipt?.sha256
					? "the session was finished, and its samples are gone"
					: "the session was started and never finished",
			);
			continue;
		}
		try {
			const result = parseResult(text);
			const found = validateResult(result, {
				session,
				runtime,
				plan,
				cases,
				cedar,
				method,
				replication,
				original: original !== undefined,
			});
			if (original && digest(originalPayload(result)) !== original)
				found.push("it is not the original evidence in originals.json");
			if (!original && registered) {
				if (!receipt) found.push(`it has no receipt in ${REGISTRY}`);
				else if (receipt.sha256 === null) found.push(`its receipt in ${REGISTRY} is not complete`);
				else if (receipt.sha256 !== digest(text))
					found.push(`it is not the file recorded in ${REGISTRY}`);
			}
			if (entry && result.environment?.rolebookSourceTree !== entry.rolebookSourceTree)
				found.push(`its source tree is not the one registered in ${REGISTRY}`);
			const host = hostProblems(result);
			if (entry && host.length === 0 && Date.parse(entry.registered) > time(result.host.finished))
				found.push("it was recorded before its replication was registered");
			problems.push(...found.map((problem) => `${name}: ${problem}`));
			sessions[session] = {
				name,
				session,
				result,
				// Only the measured values, so a rearranged or annotated copy is still a copy.
				samples: digest(measuredValues(result, runtime, plan)),
				idle: host.length === 0 && wasIdle(result, plan),
				valid: found.length === 0,
			};
		} catch (error) {
			unusable(`unreadable evidence, ${error.message}`);
		}
	}
	if (entry && canonical(entry.method) !== canonical(method))
		problems.push(`results/${replication}/ was registered with another judging method`);
	if (sessions[plan.confirmation])
		for (const session of plan.sessions)
			if (!sessions[session]) problems.push(`${plan.confirmation}: ${session} was never recorded`);
	if (Object.values(sessions).every(({ valid }) => valid))
		problems.push(...setProblems(sessions, plan));
	return { problems, sessions };
}

/**
 * Every experiment, the first one before its replications. Each is judged apart. When samples occur
 * more than once, every replication that holds them is inconclusive, because the files cannot show
 * which one is the source. The first experiment is not, since `originals.json` fixes its files.
 */
export function readExperiments(store) {
	const present = replications(store);
	const registry = readRegistry(store);
	const names = [...new Set([...present, ...registry.replications.keys()])].sort();
	const experiments = [undefined, ...names].map((replication) => {
		const exists = replication === undefined || present.includes(replication);
		const runtimes = Object.fromEntries(
			RUNTIMES.map((runtime) => [runtime, readEvidence(runtime, replication, store, registry)]),
		);
		// Registered, and nothing suggests that there ever was a session.
		const abandoned =
			registry.replications.has(replication) &&
			Object.values(runtimes).every(
				({ problems, sessions }) => problems.length === 0 && Object.keys(sessions).length === 0,
			);
		return { replication, exists, abandoned, runtimes };
	});
	const holders = new Map();
	for (const { replication, runtimes } of experiments)
		for (const evidence of Object.values(runtimes))
			for (const { name, samples } of Object.values(evidence.sessions)) {
				if (!samples) continue;
				const holder = { replication, name, evidence, label: labelOf(replication, name) };
				holders.set(samples, [...(holders.get(samples) ?? []), holder]);
			}
	for (const group of holders.values())
		for (const holder of group) {
			const others = group.filter((each) => each !== holder);
			if (holder.replication !== undefined && others.length > 0)
				holder.evidence.problems.push(
					`${holder.name} holds the same samples as ${others.map(({ label }) => label).join(", ")}`,
				);
		}
	return experiments;
}

/**
 * Throws unless a new session may be recorded. Writes nothing. `environment` is the build and host
 * about to be measured.
 */
export function checkSession(
	{ session, runtime, replication, environment, allowBusy = false },
	store,
) {
	const { plan, method } = store;
	if (!sessionNames(plan).includes(session)) throw new Error("Unknown --session");
	if (!RUNTIMES.includes(runtime)) throw new Error(`Unknown runtime ${runtime}`);
	// The confirmation can only be spent on an idle host.
	if (session === plan.confirmation && allowBusy)
		throw new Error("The confirmation does not accept --allow-busy");
	if (environment.rolebookSourceClean !== true)
		throw new Error("The Rolebook source has local changes");

	const present = replications(store);
	const registry = readRegistry(store);
	let sessions = {};
	if (replication !== undefined) {
		checkName(replication);
		const entry = registry.replications.get(replication);
		if (entry && !present.includes(replication))
			throw new Error(
				`${replication} is registered, and its directory is missing. Its name is not used again`,
			);
		if (entry && entry.rolebookSourceTree !== environment.rolebookSourceTree)
			throw new Error(`${replication} was registered for another Rolebook source tree`);
		if (entry && canonical(entry.method) !== canonical(method))
			throw new Error(`${replication} was registered with another judging method`);
	}
	if (replication === undefined || present.includes(replication)) {
		const evidence = readEvidence(runtime, replication, store, registry);
		if (
			evidence.sessions[session] ||
			receiptsOf(replication, registry)[receiptName(session, runtime)]
		)
			throw new Error(
				`${labelOf(replication, fileName(session, runtime))} was claimed before, and an experiment ` +
					"records each session once. A new experiment needs --replication",
			);
		if (evidence.problems.length > 0)
			throw new Error(
				`The experiment cannot take another session:\n${evidence.problems.join("\n")}`,
			);
		sessions = evidence.sessions;
	}
	if (session === plan.confirmation) {
		const missing = plan.sessions.filter((each) => !sessions[each]);
		if (missing.length > 0)
			throw new Error(`The confirmation needs ${missing.join(" and ")} for ${runtime} first`);
	}
	for (const { name, result } of Object.values(sessions)) {
		const different = identityDifferences(result.environment, environment);
		if (different.length > 0)
			throw new Error(
				`${name} has another ${different.join(", ")}. One experiment measures one build on one host`,
			);
	}
}

/**
 * Takes a session just before its first sample. The receipt in the registry comes first, together with
 * the replication when it is new, and the empty result file second. Both are exclusive. A receipt is
 * never removed, so a session stays spent when its file is renamed, deleted or never finished.
 */
export function claimSession(request, store) {
	checkSession(request, store);
	const { session, runtime, replication, environment } = request;
	const name = fileName(session, runtime);
	const label = labelOf(replication, name);
	const present = replication === undefined || replications(store).includes(replication);
	const updateReceipt = (change) =>
		updateRegistry(store, (content) => {
			const now = new Date().toISOString();
			if (
				replication !== undefined &&
				!present &&
				!Object.hasOwn(content.replications, replication)
			)
				content.replications[replication] = {
					registered: now,
					rolebookSourceTree: environment.rolebookSourceTree,
					method: store.method,
					sessions: {},
				};
			const receipts =
				replication === undefined ? content.first : content.replications[replication].sessions;
			receipts[receiptName(session, runtime)] = change(
				receipts[receiptName(session, runtime)],
				now,
			);
		});
	updateReceipt((receipt, claimed) => {
		if (receipt) throw new Error(`${label} was claimed before`);
		return { claimed, sha256: null };
	});
	// Another runtime may have created it since the check, and `directoryOf` still verifies it.
	if (!present) mkdirSync(`${store.results}${replication}`, { recursive: true });
	const descriptor = openSync(`${directoryOf(replication, store)}${name}`, "wx");
	return {
		label,
		/** Writes through the claimed file, so nothing placed at its path meanwhile is followed. */
		finish(result) {
			const head = { session, replication: replication ?? null, method: store.method };
			const text = serializeResult({ ...head, ...result });
			writeFileSync(descriptor, text);
			closeSync(descriptor);
			updateReceipt((receipt) => {
				if (receipt?.sha256 !== null) throw new Error(`${label} has no open receipt`);
				return { ...receipt, sha256: digest(text) };
			});
		},
	};
}

/** How every summary starts. Only a file that starts like this may be replaced. */
export const SUMMARY_HEAD = [
	"# Recorded results",
	"",
	"Written by `node report.mjs` from the raw samples in this directory. Do not edit by hand.",
];

/** Throws unless a summary can be written here safely. Checked for all before any is written. */
export function checkReplaceable(file) {
	const found = lstatSync(file, { throwIfNoEntry: false });
	if (!found) return;
	if (!found.isFile()) throw new Error(`${file} is not a regular file`);
	if (!readText(file).startsWith(`${SUMMARY_HEAD.join("\n")}\n`))
		throw new Error(`${file} was not written by report.mjs and is not replaced`);
}

/** A new file renamed over the old one, so the old path is never opened for writing. */
export function replaceFile(file, text) {
	checkReplaceable(file);
	const temporary = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	const descriptor = openSync(temporary, "wx");
	try {
		writeFileSync(descriptor, text);
		renameSync(temporary, file);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	} finally {
		closeSync(descriptor);
	}
}

/** Where the summary of an experiment belongs. */
export const summaryFile = (replication, store) => `${directoryOf(replication, store)}summary.md`;
