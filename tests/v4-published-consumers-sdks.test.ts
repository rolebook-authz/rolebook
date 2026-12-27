import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReport } from "../.github/scripts/docker-verification";
import { type ChildResult, runChild } from "../scripts/release/published/container/process";
import {
	type CommandResult,
	checkContract,
	readContract,
	type StageResult,
} from "../scripts/release/published/contract";
import type { Execute } from "../scripts/release/published/docker";
import { readStageFile } from "../scripts/release/published/files";
import {
	type Asset,
	assetNames,
	downloadAsset,
	readRelease,
	releaseTags,
} from "../scripts/release/published/github";
import { currentHost } from "../scripts/release/published/host";
import { parseArguments } from "../scripts/release/published/plan";
import { type ExitCode, type Reason, REASONS } from "../scripts/release/published/reasons";
import type { Network } from "../scripts/release/published/registry";
import { type Host, verifyPublished } from "../scripts/release/published/run";
import {
	cargoManifest,
	checkCargoLock,
	checkGoBuild,
	checkGoDatabase,
	checkGoModule,
	checkGoSettings,
	checkPythonInstall,
	GO_MODULE,
	TOKIO_VERSION,
} from "../scripts/release/published/sdk-checks";
import { GO_SETTINGS, readSdkSources, RUNTIMES } from "../scripts/release/published/sdks";
import {
	API,
	type Changes,
	COMMIT,
	cargoLock,
	contract,
	type FakeStage,
	GO_SUMS,
	githubRecords,
	goBuild,
	goLookup,
	goodOutput,
	goodRequests,
	goRecord,
	pythonInstall,
	type releaseRecord,
	respondFrom,
	runSdkStage,
	SIGNATURE,
	STORAGE,
	succeeded,
	tagRecord,
	VERSION,
	WHEEL_SHA256,
} from "./published-consumers/fake-sdk-release";
import { createFixture, rehearsalOrigins, rehearse } from "./published-consumers/sdk-rehearsal";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const CLIENTS = ["python", "go", "rust"] as const;
const release = { version: VERSION, commit: COMMIT };

const temporary: string[] = [];
function directory(): string {
	const path = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-published-sdk-test-")));
	temporary.push(path);
	return path;
}
afterEach(() => {
	for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const reasonOf = (work: () => unknown): string => {
	try {
		work();
		return "accepted";
	} catch (error) {
		return (error as { reason?: string }).reason ?? String(error);
	}
};

const at = <Item>(items: Item[], index: number): Item => {
	const item = items[index];
	if (item === undefined) throw new Error(`No item ${index}`);
	return item;
};

type Requested = { url: string; init: RequestInit };
type Answer = Response | Error | undefined;
function network(respond: (url: string) => Answer | Promise<Answer>) {
	const requests: Requested[] = [];
	const waits: number[] = [];
	const value: Network = {
		signal: new AbortController().signal,
		fetch: async (url, init) => {
			requests.push({ url, init });
			const response = await respond(url);
			if (!response) throw new Error(`Unexpected request: ${url}`);
			if (response instanceof Error) throw response;
			return response;
		},
		delay: async (ms) => waits.push(ms),
	};
	return { value, requests, waits };
}
const status = (code: number, headers: Record<string, string> = {}) =>
	new Response(null, { status: code, headers });
/** Both orders in which a definite answer and an unreadable one can arrive, by which one is late. */
const ORDERS = ["definite", "unreadable"] as const;
const LATE_MS = 5;

describe("SDK selection", () => {
	test("needs an explicit version, under the same rule as the release tool", () => {
		const rule = /re\.fullmatch\(r"(0[^"]+)", version\)/.exec(read("sdks/release/release.py"))?.[1];
		const released = new RegExp(`^(?:${rule})$`);
		const versions = [
			"0.1.0",
			"0.0.0",
			"0.10.20",
			"1.0.0",
			"v0.1.0",
			"0.1",
			"0.01.0",
			"0.1.0-rc.1",
		];
		for (const version of [...versions, "0.1.0\n", "latest", "", "0.1.0 "]) {
			const accepted = !version.endsWith("\n") && released.test(version);
			for (const ecosystem of ["sdks", "all"] as const) {
				const parse = () => parseArguments(["--only", ecosystem, "--sdk-version", version]);
				if (accepted) expect(parse()).toEqual({ ecosystem, sdkVersion: version });
				else expect(parse).toThrow("INVALID_USAGE");
			}
		}
		expect(released.test("0.1.0")).toBe(true);
	});

	test("takes the two options in any order and refuses anything else", () => {
		expect(parseArguments(["--", "--sdk-version", "0.1.0", "--only", "sdks"])).toEqual({
			ecosystem: "sdks",
			sdkVersion: "0.1.0",
		});
		for (const argv of [
			["--only", "sdks"],
			["--only", "all"],
			["--only", "sdks", "--sdk-version"],
			["--sdk-version", "0.1.0"],
			["--only", "go", "--sdk-version", "0.1.0"],
			["--only", "sdks", "--sdk-version", "0.1.0", "--sdk-version", "0.1.0"],
			["--only", "sdks", "--sdk-version", "0.1.0", "--assets", "dist"],
			["--only", "sdks", "--sdk-version", "0.1.0", "extra"],
		])
			expect(() => parseArguments(argv)).toThrow("INVALID_USAGE");
	});

	test("pins the runtimes that release the SDKs, by image digest", () => {
		const workflow = read(".github/workflows/sdk-release.yml");
		expect(workflow).toContain(`python-version: '${RUNTIMES.python.version}'`);
		expect(workflow).toContain(`go-version: '${RUNTIMES.go.version}'`);
		expect(workflow).toContain(`toolchain: '${RUNTIMES.rust.version}'`);
		for (const { version, image } of Object.values(RUNTIMES)) {
			expect(image).toContain(`:${version}-`);
			expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
		}
		const lock = Bun.TOML.parse(read("sdks/rust/Cargo.lock")) as {
			package: { name: string; version: string }[];
		};
		expect(lock.package.find(({ name }) => name === "tokio")?.version).toBe(TOKIO_VERSION);
		const { package: crate } = Bun.TOML.parse(read("sdks/rust/Cargo.toml")) as {
			package: Record<string, string>;
		};
		const { package: consumer } = Bun.TOML.parse(cargoManifest(VERSION)) as {
			package: Record<string, string>;
		};
		expect(consumer["rust-version"]).toBe(crate["rust-version"] ?? "");
	});
});

describe("SDK release lookup", () => {
	const lookup = (edit: (records: Record<string, any>) => void = () => {}) => {
		const records = githubRecords();
		edit(records);
		const host = network((url) => respondFrom(records, url));
		return { ...host, result: readRelease(VERSION, host.value) };
	};
	const releasePath = `/releases/tags/sdk/v${VERSION}`;
	const tagPath = (tag: string) => `/git/ref/tags/${tag}`;

	test("reads a complete release without credentials or redirects", async () => {
		const { result, requests } = lookup();
		const found = await result;
		expect(found).toMatchObject(release);
		expect(found.assets.map(({ name }) => name)).toEqual(Object.values(assetNames(VERSION)));
		expect(requests.map(({ url }) => url)).toEqual([
			`${API}${releasePath}`,
			...releaseTags(VERSION).map((tag) => `${API}${tagPath(tag)}`),
		]);
		for (const { init } of requests) {
			expect(init).toMatchObject({ redirect: "manual", credentials: "omit" });
			expect(Object.keys(init.headers ?? {}).sort()).toEqual([
				"accept",
				"user-agent",
				"x-github-api-version",
			]);
		}
	});

	test("calls a version unpublished only when its release and all four tags are absent", async () => {
		const absent = lookup((records) => {
			for (const path of Object.keys(records)) if (path !== "") delete records[path];
		});
		await expect(absent.result).rejects.toMatchObject({ reason: "SDK_UNPUBLISHED" });
		expect(absent.requests).toHaveLength(6);
		expect(REASONS.SDK_UNPUBLISHED).toBe(3);

		for (const tag of releaseTags(VERSION)) {
			const { result } = lookup((records) => {
				for (const path of Object.keys(records))
					if (path !== "" && path !== tagPath(tag)) delete records[path];
			});
			await expect(result).rejects.toMatchObject({ reason: "SDK_RELEASE_INCOMPLETE" });
		}
		expect(REASONS.SDK_RELEASE_INCOMPLETE).toBe(1);
	});

	test("fails a visible release that lacks any of its tags", async () => {
		for (const tag of releaseTags(VERSION)) {
			const { result } = lookup((records) => delete records[tagPath(tag)]);
			await expect(result).rejects.toMatchObject({ reason: "SDK_RELEASE_INCOMPLETE" });
		}
	});

	/** Answers some tags with a rate limit and lets either those or the other tags answer late. */
	const partlyLimited = (
		late: (typeof ORDERS)[number],
		limited: readonly string[],
		edit: (records: Record<string, any>) => void,
	) => {
		const records = githubRecords();
		edit(records);
		const paths = limited.map((tag) => `${API}${tagPath(tag)}`);
		return network(async (url) => {
			const unreadable = paths.includes(url);
			if (url.includes("/git/ref/") && unreadable === (late === "unreadable"))
				await Bun.sleep(LATE_MS);
			return unreadable ? status(429) : respondFrom(records, url);
		});
	};
	const [releaseTag, pythonTag = "", goTag = "", rustTag = ""] = releaseTags(VERSION);
	const absentExcept =
		(...kept: string[]) =>
		(records: Record<string, unknown>) => {
			for (const path of Object.keys(records))
				if (path !== "" && !kept.map(tagPath).includes(path)) delete records[path];
		};

	test("reports a definite contradiction between tags, whatever else is unreadable", async () => {
		const others = [releaseTag, pythonTag, goTag];
		const cases: [Reason, readonly string[], (records: Record<string, any>) => void][] = [
			// No visible release, but a tag that a stopped publish left behind.
			["SDK_RELEASE_INCOMPLETE", others, absentExcept(rustTag)],
			["SDK_RELEASE_INCOMPLETE", [rustTag], absentExcept(releaseTag)],
			// A visible release with a tag that is absent, annotated or on another commit.
			["SDK_RELEASE_INCOMPLETE", others, (records) => delete records[tagPath(rustTag)]],
			[
				"SDK_TAG_MISMATCH",
				others,
				(records) => {
					records[tagPath(rustTag)] = tagRecord(rustTag, COMMIT, "tag");
				},
			],
			[
				"SDK_TAG_MISMATCH",
				[releaseTag],
				(records) => {
					records[tagPath(rustTag)] = tagRecord(rustTag, "d".repeat(40));
				},
			],
			// The rest is as it should be, so the unreadable tags decide.
			["GITHUB_UNAVAILABLE", [goTag], () => {}],
			["GITHUB_UNAVAILABLE", releaseTags(VERSION), () => {}],
			["GITHUB_UNAVAILABLE", [goTag], absentExcept()],
			["GITHUB_UNAVAILABLE", releaseTags(VERSION), absentExcept()],
		];
		for (const late of ORDERS)
			for (const [reason, limited, edit] of cases) {
				const { value, requests } = partlyLimited(late, limited, edit);
				const found = await readRelease(VERSION, value).catch((error) => error);
				expect({ late, limited, reason: found.reason }).toEqual({ late, limited, reason });
				// It waited for every tag: one request each, and three for each that is limited.
				expect(requests.filter(({ url }) => url.includes("/git/ref/"))).toHaveLength(
					4 + 2 * limited.length,
				);
			}
	});

	test("never takes an unreadable answer for an absent release", async () => {
		const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
		const withoutRelease = (records: Record<string, unknown>) => {
			for (const path of Object.keys(records)) if (path !== "") delete records[path];
		};
		const answers = [
			status(301, { location: `${API}/elsewhere` }),
			status(401),
			status(403, { "x-ratelimit-remaining": "0" }),
			status(429),
			status(500),
			new Response("{"),
			new Response("null"),
			new Response("[]"),
			new Response(new Uint8Array(1024 * 1024 + 1)),
		];
		for (const answer of answers) {
			const first = lookup((records) => {
				records[releasePath] = answer.clone();
			});
			await expect(first.result).rejects.toMatchObject({ reason: "GITHUB_UNAVAILABLE" });
			for (const path of ["", tagPath(`sdks/go/v${VERSION}`)]) {
				const later = lookup((records) => {
					withoutRelease(records);
					records[path] = answer.clone();
				});
				await expect(later.result).rejects.toMatchObject({ reason: "GITHUB_UNAVAILABLE" });
			}
		}
		for (const repository of [undefined, { full_name: "example/rolebook", private: false }]) {
			const { result } = lookup((records) => {
				withoutRelease(records);
				if (repository) records[""] = repository;
				else delete records[""];
			});
			await expect(result).rejects.toMatchObject({ reason: "GITHUB_UNAVAILABLE" });
		}
		const down = network(() => reset);
		await expect(readRelease(VERSION, down.value)).rejects.toMatchObject({
			reason: "GITHUB_UNAVAILABLE",
		});
		expect(down.requests).toHaveLength(3);
		expect(down.waits).toEqual([1000, 2000]);
		expect(REASONS.GITHUB_UNAVAILABLE).toBe(2);
	});

	test("recovers from a transient fault, and does not repeat a refusal", async () => {
		let faults = 2;
		const records = githubRecords();
		const flaky = network((url) => (faults-- > 0 ? status(503) : respondFrom(records, url)));
		expect(await readRelease(VERSION, flaky.value)).toMatchObject(release);
		expect(flaky.waits).toEqual([1000, 2000]);
		const refused = network(() => status(403));
		await expect(readRelease(VERSION, refused.value)).rejects.toThrow("GITHUB_UNAVAILABLE");
		expect(refused.requests).toHaveLength(1);
	});

	test("refuses drafts, other releases and any asset set but the uploaded five", async () => {
		type Record = ReturnType<typeof releaseRecord>;
		const edits: ((record: Record) => void)[] = [
			(record) => {
				record.draft = true;
			},
			(record) => {
				record.prerelease = true;
			},
			(record) => {
				record.published_at = null;
			},
			(record) => {
				record.tag_name = "sdk/v0.2.0";
			},
			(record) => {
				record.url = "https://api.github.com/repos/example/rolebook/releases/7";
			},
			(record) => record.assets.pop(),
			(record) => record.assets.push({ ...at(record.assets, 0), id: 9 }),
			(record) => {
				record.assets = [];
			},
			// An upload that stopped halfway leaves an asset that is not in the "uploaded" state.
			...[
				{ state: "starter" },
				{ size: 0 },
				{ size: 16 * 1024 * 1024 + 1 },
				{ size: 1.5 },
				{ digest: "sha1:abc" },
				{ name: "other.whl" },
				{ id: 99 },
				{ url: `${STORAGE}/1` },
			].map((change) => (record: Record) => {
				Object.assign(at(record.assets, 0), change);
			}),
		];
		for (const edit of edits) {
			const { result } = lookup((records) => edit(records[releasePath]));
			await expect(result).rejects.toMatchObject({ reason: "SDK_RELEASE_INVALID" });
		}
		expect(REASONS.SDK_RELEASE_INVALID).toBe(1);
	});

	test("requires all four tags to be lightweight and on one commit", async () => {
		for (const tag of releaseTags(VERSION))
			for (const record of [
				tagRecord(tag, "d".repeat(40)),
				tagRecord(tag, COMMIT, "tag"),
				tagRecord(tag, "main"),
				tagRecord("sdk/v0.2.0"),
				{},
			]) {
				const { result } = lookup((records) => {
					records[tagPath(tag)] = record;
				});
				await expect(result).rejects.toMatchObject({ reason: "SDK_TAG_MISMATCH" });
			}
	});
});

describe("SDK asset download", () => {
	const text = "asset bytes";
	const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
	const asset: Asset = { id: 5, name: "release.json", size: text.length, digest };
	const start = `${API}/releases/assets/5`;
	const storage = `${STORAGE}/5?${SIGNATURE}`;
	const redirect = (location: string) => status(302, { location });
	const download = (answers: Record<string, () => Response | Error>, wanted = asset) => {
		const host = network((url) => answers[url]?.());
		return { ...host, result: downloadAsset(wanted, host.value) };
	};

	test("follows GitHub's own redirect by asset ID, without credentials", async () => {
		const { result, requests } = download({
			[start]: () => redirect(storage),
			[storage]: () => new Response(text),
		});
		expect((await result).toString()).toBe(text);
		expect(requests.map(({ url }) => url)).toEqual([start, storage]);
		for (const { init } of requests) {
			expect(init).toMatchObject({ redirect: "manual", credentials: "omit" });
			expect(init.headers).not.toHaveProperty("authorization");
		}
		// GitHub has no digest for some older assets. release.py still checks them all.
		const { digest: _, ...undigested } = asset;
		const direct = download({ [start]: () => new Response(text) }, undigested);
		expect((await direct.result).toString()).toBe(text);
	});

	test("refuses every other redirect, a loop and a long chain", async () => {
		for (const location of [
			"",
			"/relative",
			"http://release-assets.githubusercontent.com/5",
			"https://release-assets.githubusercontent.com:8443/5",
			"https://user:password@release-assets.githubusercontent.com/5",
			"https://release-assets.githubusercontent.com.example.com/5",
			"https://example.com/5",
			"https://127.0.0.1/5",
			"file:///etc/passwd",
			start,
		]) {
			const { result, requests } = download({ [start]: () => redirect(location) });
			await expect(result).rejects.toMatchObject({ reason: "ASSET_REDIRECT_REFUSED" });
			expect(requests).toHaveLength(1);
		}
		const loop = download({
			[start]: () => redirect(storage),
			[storage]: () => redirect(storage),
		});
		await expect(loop.result).rejects.toMatchObject({ reason: "ASSET_REDIRECT_REFUSED" });
		let hop = 0;
		const chain = network(() => redirect(`${STORAGE}/${hop++}?${SIGNATURE}`));
		const error = await downloadAsset(asset, chain.value).catch((caught) => caught);
		expect(error).toMatchObject({ reason: "ASSET_REDIRECT_REFUSED" });
		expect(chain.requests).toHaveLength(4);
		// The query of a storage address is a credential, so no error may repeat it.
		expect(`${error} ${JSON.stringify(error)}`).not.toContain(SIGNATURE);
		expect(REASONS.ASSET_REDIRECT_REFUSED).toBe(1);
	});

	test("stops reading at the recorded size, and requires the size and the digest", async () => {
		let sent = 0;
		const endless = () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						sent++;
						controller.enqueue(new Uint8Array(1024));
					},
				}),
			);
		const oversized = download({ [start]: endless });
		await expect(oversized.result).rejects.toMatchObject({ reason: "SDK_ASSET_MISMATCH" });
		expect(sent).toBeLessThan(10);
		for (const body of ["short", "other bytes", ""]) {
			const { result, requests } = download({ [start]: () => new Response(body) });
			await expect(result).rejects.toMatchObject({
				reason: "SDK_ASSET_MISMATCH",
				subject: "release.json",
			});
			expect(requests).toHaveLength(1);
		}
	});

	test("retries transient faults twice, from the start", async () => {
		let attempts = 0;
		const recovered = download({
			[start]: () => redirect(storage),
			[storage]: () => (++attempts < 3 ? status(503) : new Response(text)),
		});
		expect((await recovered.result).toString()).toBe(text);
		expect(recovered.waits).toEqual([1000, 2000]);
		expect(recovered.requests).toHaveLength(6);
		for (const answer of [() => status(503), () => status(404), () => status(403)]) {
			const { result } = download({ [start]: answer });
			await expect(result).rejects.toMatchObject({ reason: "GITHUB_UNAVAILABLE" });
		}
	});
});

describe("SDK contract checks", () => {
	const corpus = () => JSON.parse(read("sdks/conformance/decision-service-v1.json"));
	const good = (): StageResult => ({
		commands: { client: succeeded(goodOutput()) },
		requests: goodRequests(),
	});

	test("takes an allow, a denial and a protocol error from the shared corpus", () => {
		expect(contract.cases.map(({ name }) => name)).toEqual([
			"check-allowed",
			"check-not-granted",
			"check-allowed-contradicts-code",
		]);
		const id = "a5000000000000000000000000000001";
		expect(contract.cases.map(({ line }) => line)).toEqual([
			`allowed ALLOWED ${id} permit`,
			`denied NOT_GRANTED ${id} refuse`,
			"unavailable protocol refuse",
		]);
		checkContract(contract, good());
	});

	test("refuses a corpus without exactly these cases", () => {
		const vector = (copy: any, name: string) =>
			copy.vectors.find((entry: { name: string }) => entry.name === name);
		const edits: ((copy: any) => void)[] = [
			(copy) => {
				copy.vectors = [];
			},
			(copy) => copy.vectors.push(vector(copy, "check-allowed")),
			(copy) => {
				vector(copy, "check-not-granted").input.check.action = "edit";
			},
			(copy) => {
				vector(copy, "check-allowed").response.delayMs = 1000;
			},
			(copy) => {
				vector(copy, "check-allowed").expected.outcome = "denied";
			},
			(copy) => {
				vector(copy, "check-allowed-contradicts-code").enforce = "permit";
			},
			(copy) => {
				delete copy.client;
			},
		];
		for (const edit of edits) {
			const copy = corpus();
			edit(copy);
			expect(() => readContract(JSON.stringify(copy))).toThrow("CONTRACT_INVALID");
		}
		expect(() => readContract("{")).toThrow("CONTRACT_INVALID");
	});

	test("fails a wrong, missing, extra or reordered result, and any other output", () => {
		const [allowed = "", denied = "", refused = ""] = contract.cases.map(({ line }) => line);
		for (const lines of [
			[denied, denied, refused],
			[allowed, allowed, refused],
			[allowed, denied, allowed],
			[allowed, denied, denied],
			[allowed, denied, "unavailable other refuse"],
			[allowed, denied, "unavailable protocol permit"],
			[allowed.replace("permit", "refuse"), denied, refused],
			[allowed.replace("a5", "b5"), denied, refused],
			[allowed, denied],
			[allowed, denied, refused, allowed],
			[denied, allowed, refused],
			[],
		]) {
			const result = good();
			result.commands.client = succeeded(lines.map((line) => `${line}\n`).join(""));
			expect(() => checkContract(contract, result)).toThrow("SDK_CONTRACT_FAILED");
		}
		const noisy = good();
		noisy.commands.client = succeeded(goodOutput(), { stderr: "warning" });
		expect(() => checkContract(contract, noisy)).toThrow("SDK_CONTRACT_FAILED");
	});

	test("requires exactly three requests with the exact method, path, headers and body", () => {
		type Sent = ReturnType<typeof goodRequests>;
		const edits: ((requests: Sent) => unknown)[] = [
			(requests) => requests.pop(),
			(requests) => requests.push(at(requests, 0)),
			(requests) => requests.splice(0),
			...[0, 1, 2].flatMap((index) => [
				(requests: Sent) => {
					at(requests, index).method = "GET";
				},
				(requests: Sent) => {
					at(requests, index).path += "?x=1";
				},
				(requests: Sent) => {
					at(requests, index).body = {};
				},
				(requests: Sent) => {
					at(requests, index).body = null;
				},
				(requests: Sent) => {
					at(requests, index).headers = at(requests, index).headers.slice(1);
				},
				(requests: Sent) => at(requests, index).headers.push(["authorization", "Bearer other"]),
			]),
		];
		for (const edit of edits) {
			const requests = goodRequests();
			edit(requests);
			expect(() => checkContract(contract, { ...good(), requests })).toThrow("SDK_CONTRACT_FAILED");
		}
	});

	test("a stub fault cannot prove a missing request or erase a recorded failure", () => {
		const requests = goodRequests();
		const partial = [at(requests, 0), null, at(requests, 2)];
		expect(reasonOf(() => checkContract(contract, { ...good(), requests: partial }))).toBe(
			"SDK_CONTRACT_FAILED",
		);
		for (const stubError of ["STAGE_CRASHED", "STAGE_TIMEOUT"] as const) {
			for (const snapshot of [requests, partial, []]) {
				const result = { ...good(), requests: snapshot, stubError };
				expect(reasonOf(() => checkContract(contract, result))).toBe(stubError);
			}
			const bad = { ...good(), requests: [{ error: 400 }], stubError };
			expect(reasonOf(() => checkContract(contract, bad))).toBe("SDK_CONTRACT_FAILED");
		}
	});

	test("a dropped stub reply can change the output of a successful client", () => {
		for (const index of [0, 1, 2]) {
			const lines = contract.cases.map(({ line }) => line);
			lines[index] = "unavailable other refuse";
			const commands = { client: succeeded(`${lines.join("\n")}\n`) };
			const result = { ...good(), commands };
			expect(reasonOf(() => checkContract(contract, result))).toBe("SDK_CONTRACT_FAILED");
			for (const stubError of ["STAGE_CRASHED", "STAGE_TIMEOUT"] as const) {
				expect(reasonOf(() => checkContract(contract, { ...result, stubError }))).toBe(stubError);
			}
		}
	});

	test("separates a client that failed from one that proved nothing", () => {
		const cases: [Partial<CommandResult> | undefined, Reason][] = [
			[{ status: 1 }, "SDK_CONTRACT_FAILED"],
			[{ truncated: true, status: null }, "SDK_CONTRACT_FAILED"],
			[{ timedOut: true, status: null }, "STAGE_TIMEOUT"],
			[{ status: null }, "STAGE_CRASHED"],
			[undefined, "STAGE_CRASHED"],
		];
		for (const [change, reason] of cases) {
			const commands: StageResult["commands"] = change
				? { client: succeeded(goodOutput(), change) }
				: {};
			expect(reasonOf(() => checkContract(contract, { ...good(), commands }))).toBe(reason);
		}
		expect(reasonOf(() => checkContract(contract, null))).toBe("STAGE_CRASHED");
	});
});

describe("Go evidence", () => {
	const module = (edit: (record: any) => void = () => {}, change: Partial<CommandResult> = {}) => {
		const record = goRecord();
		edit(record);
		return checkGoModule(succeeded(JSON.stringify(record), change), release);
	};

	test("requires direct reads, the public checksum database and no exception to either", () => {
		expect(GO_SETTINGS).toMatchObject({
			GOPROXY: "direct",
			GOSUMDB: "sum.golang.org",
			GOWORK: "off",
			GOTOOLCHAIN: "local",
			GOPRIVATE: "",
			GONOPROXY: "",
			GONOSUMDB: "",
			GOINSECURE: "",
		});
		const reported = { ...GO_SETTINGS, GOVERSION: "go1.27.3", GOOS: "linux" };
		checkGoSettings(JSON.stringify(reported), "1.27.3", GO_SETTINGS);
		for (const [name, value] of [
			["GOPROXY", "https://proxy.golang.org,direct"],
			["GOPROXY", "off"],
			["GOSUMDB", "off"],
			["GONOSUMDB", "github.com/rolebook-authz/*"],
			["GOPRIVATE", "*"],
			["GOINSECURE", "*"],
			["GOFLAGS", "-insecure"],
			["GOTOOLCHAIN", "auto"],
			["GOWORK", "/tmp/go.work"],
			["GOWORK", undefined],
		] as const)
			expect(() =>
				checkGoSettings(JSON.stringify({ ...reported, [name]: value }), "1.27.3", GO_SETTINGS),
			).toThrow("TOOL_SETTINGS_MISMATCH");
		for (const text of [JSON.stringify({ ...reported, GOVERSION: "go1.26.0" }), "", "{"])
			expect(() => checkGoSettings(text, "1.27.3", GO_SETTINGS)).toThrow("TOOL_VERSION_MISMATCH");
	});

	test("accepts the module that Git served at the release commit", () => {
		expect(module()).toEqual(GO_SUMS);
	});

	test("fails an origin that contradicts the release", () => {
		for (const [name, value] of Object.entries({
			VCS: "hg",
			URL: "https://github.com/example/rolebook",
			Subdir: "sdks/python",
			Ref: "refs/tags/sdks/go/v0.2.0",
			Hash: "d".repeat(40),
		})) {
			const wrong = () =>
				module((record) => {
					record.Origin[name] = value;
				});
			expect(reasonOf(wrong)).toBe("GO_ORIGIN_MISMATCH");
			// A contradiction counts even when another field is absent.
			const partial = () =>
				module((record) => {
					record.Origin = { [name]: value };
				});
			expect(reasonOf(partial)).toBe("GO_ORIGIN_MISMATCH");
		}
		expect(REASONS.GO_ORIGIN_MISMATCH).toBe(1);
	});

	test("keeps a contradictory origin when the download later fails", () => {
		const failed = (change: Partial<CommandResult>) =>
			module(
				(record) => {
					record.Origin.Hash = "d".repeat(40);
					record.Error = "dial tcp: i/o timeout";
					delete record.Sum;
				},
				{ status: 1, ...change },
			);
		expect(reasonOf(() => failed({}))).toBe("GO_ORIGIN_MISMATCH");
		expect(reasonOf(() => failed({ status: 0 }))).toBe("GO_ORIGIN_MISMATCH");
		expect(reasonOf(() => failed({ truncated: true }))).toBe("GO_MODULE_UNAVAILABLE");
		expect(reasonOf(() => failed({ timedOut: true }))).toBe("STAGE_TIMEOUT");
		expect(reasonOf(() => failed({ stderr: "checksum mismatch" }))).toBe("GO_CHECKSUM_MISMATCH");
	});

	test("is inconclusive when the origin or any of its fields is absent", () => {
		for (const name of ["VCS", "URL", "Subdir", "Ref", "Hash"])
			for (const value of [undefined, ""]) {
				const missing = () =>
					module((record) => {
						record.Origin[name] = value;
					});
				expect(reasonOf(missing)).toBe("GO_ORIGIN_MISSING");
			}
		const none = () =>
			module((record) => {
				delete record.Origin;
			});
		expect(reasonOf(none)).toBe("GO_ORIGIN_MISSING");
		expect(REASONS.GO_ORIGIN_MISSING).toBe(2);
	});

	test("refuses another module, a replacement and missing sums", () => {
		const cases: [Record<string, unknown>, Reason][] = [
			[{ Path: "github.com/example/rolebook/sdks/go" }, "GO_MODULE_MISMATCH"],
			[{ Version: "v0.1.1-0.20260101000000-cccccccccccc" }, "GO_MODULE_MISMATCH"],
			[{ Replace: { Path: "../sdks/go" } }, "GO_MODULE_MISMATCH"],
			[{ Sum: undefined }, "GO_CHECKSUM_UNPROVEN"],
			[{ GoModSum: "h1:short=" }, "GO_CHECKSUM_UNPROVEN"],
		];
		for (const [change, reason] of cases)
			expect(reasonOf(() => module((record) => Object.assign(record, change)))).toBe(reason);
	});

	test("separates a checksum contradiction from an unreachable source", () => {
		const failed = { status: 1 };
		const mismatch = "verifying module: checksum mismatch\n\nSECURITY ERROR";
		const cases: [() => unknown, Reason][] = [
			[
				() => module((record) => Object.assign(record, { Error: mismatch }), failed),
				"GO_CHECKSUM_MISMATCH",
			],
			[() => module(undefined, { ...failed, stderr: mismatch }), "GO_CHECKSUM_MISMATCH"],
			[
				() => module((record) => Object.assign(record, { Error: "dial tcp: i/o timeout" }), failed),
				"GO_MODULE_UNAVAILABLE",
			],
			[() => module((record) => Object.assign(record, { Error: "x" })), "GO_MODULE_UNAVAILABLE"],
			[() => module(undefined, { truncated: true }), "GO_MODULE_UNAVAILABLE"],
			[() => module(undefined, { timedOut: true, status: null }), "STAGE_TIMEOUT"],
			[() => checkGoModule(succeeded(""), release), "GO_MODULE_UNAVAILABLE"],
		];
		for (const [work, reason] of cases) expect(reasonOf(work)).toBe(reason);
		expect(REASONS.GO_CHECKSUM_MISMATCH).toBe(1);
		expect(REASONS.GO_MODULE_UNAVAILABLE).toBe(2);
	});

	test("requires the checksum database's record for the module and its go.mod", () => {
		checkGoDatabase(goLookup(), VERSION, GO_SUMS);
		const other = `h1:${"C".repeat(43)}=`;
		const cases: [string | undefined, Reason][] = [
			[undefined, "GO_CHECKSUM_UNPROVEN"],
			["", "GO_CHECKSUM_UNPROVEN"],
			[`${GO_MODULE} v${VERSION} ${GO_SUMS.sum}\n`, "GO_CHECKSUM_UNPROVEN"],
			[goLookup().replaceAll(VERSION, "0.2.0"), "GO_CHECKSUM_UNPROVEN"],
			[goLookup({ ...GO_SUMS, sum: other }), "GO_CHECKSUM_MISMATCH"],
			[goLookup({ ...GO_SUMS, goModSum: other }), "GO_CHECKSUM_MISMATCH"],
			[`${goLookup()}${GO_MODULE} v${VERSION} ${other}\n`, "GO_CHECKSUM_MISMATCH"],
		];
		for (const [text, reason] of cases)
			expect(reasonOf(() => checkGoDatabase(text, VERSION, GO_SUMS))).toBe(reason);
	});

	test("requires the built program to hold only the verified module", () => {
		checkGoBuild(JSON.stringify(goBuild()), VERSION, GO_SUMS);
		const [module] = goBuild().Deps;
		for (const Deps of [
			undefined,
			[],
			[module, { Path: "example.com/other", Version: "v1.0.0" }],
			[{ ...module, Replace: { Path: "/checkout/sdks/go" } }],
			[{ ...module, Version: "(devel)" }],
			[{ ...module, Sum: undefined }],
			[{ ...module, Path: "example.com/rolebook" }],
		])
			expect(() => checkGoBuild(JSON.stringify({ Deps }), VERSION, GO_SUMS)).toThrow(
				"SDK_INSTALL_FAILED",
			);
	});
});

describe("Rust evidence", () => {
	const lockReason = (text: string | undefined) => reasonOf(() => checkCargoLock(text, release));

	test("asks for the release by its Git tag, with one exact Tokio and no local path", () => {
		const { dependencies } = Bun.TOML.parse(cargoManifest(VERSION)) as {
			dependencies: Record<string, unknown>;
		};
		expect(dependencies).toEqual({
			rolebook: {
				git: "https://github.com/rolebook-authz/rolebook.git",
				tag: `sdks/rust/v${VERSION}`,
			},
			tokio: { version: `=${TOKIO_VERSION}`, features: ["macros", "rt", "time"] },
		});
	});

	test("accepts the release commit and records what else was locked", () => {
		expect(checkCargoLock(cargoLock(), release)).toEqual([
			`tokio@${TOKIO_VERSION} sha256:${"e".repeat(64)}`,
		]);
	});

	test("fails a crate from any other source", () => {
		const lock = cargoLock();
		const source = /source = "git\+[^"]+"\n/;
		for (const text of [
			cargoLock("d".repeat(40)),
			lock.replace("sdks%2Frust%2Fv0.1.0", "sdks%2Frust%2Fv0.2.0"),
			lock.replace("?tag=", "?branch="),
			lock.replace("rolebook-authz/rolebook.git", "example/rolebook.git"),
			lock.replace(source, ""),
			lock.replace(source, 'source = "registry+https://github.com/rust-lang/crates.io-index"\n'),
			lock.replace(`version = "${VERSION}"`, 'version = "0.2.0"'),
		]) {
			expect(text).not.toBe(lock);
			expect(lockReason(text)).toBe("RUST_SOURCE_MISMATCH");
		}
	});

	test("fails a lock with another registry, no checksum, a duplicate or another Tokio", () => {
		const lock = cargoLock();
		const [, crate = ""] = /(\[\[package\]\]\nname = "rolebook"[\s\S]+?\n)\n/.exec(lock) ?? [];
		for (const text of [
			undefined,
			"",
			"[[package",
			lock.replace("version = 4", "version = 3"),
			lock.replace("rust-lang/crates.io-index", "example/index"),
			lock.replace(/checksum = "e+"\n/, ""),
			lock.replace(`"${TOKIO_VERSION}"`, '"1.0.0"'),
			lock.replace(crate, ""),
			lock + crate,
			lock.replace(' "rolebook",\n', ' "rolebook",\n "extra",\n'),
			`${lock}\n[[package]]\nname = "extra"\nversion = "1.0.0"\n`,
		]) {
			expect(text).not.toBe(lock);
			expect(lockReason(text)).toBe("RUST_LOCK_INVALID");
		}
	});
});

describe("Python evidence", () => {
	test("requires only the verified wheel, in the consumer's own environment", () => {
		const check = (edit: (found: any) => void = () => {}) => {
			const found = pythonInstall(WHEEL_SHA256);
			edit(found);
			checkPythonInstall(
				JSON.stringify(found),
				{ version: VERSION, wheelSha256: WHEEL_SHA256 },
				"3.13.9",
			);
		};
		check();
		expect(() => check((found) => Object.assign(found, { python: "3.12.0" }))).toThrow(
			"TOOL_VERSION_MISMATCH",
		);
		for (const change of [
			{ distributions: [] },
			{ distributions: [`rolebook==${VERSION}`, "requests==2.0.0"] },
			{ distributions: ["rolebook==0.2.0"] },
			{ module: "/checkout/sdks/python/src/rolebook/__init__.py" },
			{ module: "/consumer/venv/../other/site-packages/rolebook/__init__.py" },
			{ origin: null },
			{ origin: { url: "file:///checkout/sdks/python", dir_info: { editable: true } } },
			{ origin: { ...pythonInstall(WHEEL_SHA256).origin, archive_info: {} } },
			{ origin: pythonInstall("0".repeat(64)).origin },
			{ typed: false },
			{ contract: false },
			{ contract: undefined },
			{ contract: 73 },
		])
			expect(() => check((found) => Object.assign(found, change))).toThrow("SDK_INSTALL_FAILED");
	});
});

describe("the installed Python contract", () => {
	/** Runs the real program on a copy of this checkout's package, with an edited contract file. */
	const installed = async (edit: (text: string) => string) => {
		const site = directory();
		const source = join(root, "sdks/python/src/rolebook");
		cpSync(source, join(site, "rolebook"), {
			recursive: true,
			filter: (path) => !path.endsWith("__pycache__"),
		});
		const information = join(site, `rolebook-${VERSION}.dist-info`);
		mkdirSync(information);
		writeFileSync(
			join(information, "METADATA"),
			`Metadata-Version: 2.1\nName: rolebook\nVersion: ${VERSION}\n`,
		);
		const text = edit(readFileSync(join(source, "_schemas.json"), "utf8"));
		writeFileSync(join(site, "rolebook/_schemas.json"), text);
		const program = join(root, "scripts/release/published/consumer/python/installed.py");
		const { status: exit, stdout } = await runChild("python3", ["-B", program], {
			env: { PATH: process.env.PATH ?? "", PYTHONPATH: site },
			timeoutMs: 20_000,
			maxOutputBytes: 1024 * 1024,
		});
		if (exit !== 0) return "failed";
		const report = JSON.parse(stdout);
		expect(report).toMatchObject({
			python: expect.stringMatching(/^3\.\d+\.\d+$/),
			distributions: expect.arrayContaining([`rolebook==${VERSION}`]),
			module: join(site, "rolebook/__init__.py"),
			origin: null,
			typed: true,
		});
		return report.contract;
	};
	const withResult = (schema: unknown) => (text: string) =>
		JSON.stringify({ ...JSON.parse(text), AuthorizeResult: schema });

	test("accepts the contract of the client", async () => {
		expect(await installed((text) => text)).toBe(true);
	}, 20_000);

	test("refuses a file that has entries but not the contract", async () => {
		const cases: [(text: string) => string, unknown][] = [
			[(text) => text.slice(0, -10), "failed"],
			[() => '["AuthorizeResult"]', "failed"],
			[() => '{"Other":{"type":"object"}}', "failed"],
			[withResult(undefined), "failed"],
			// These load, but accept everything or nothing.
			[withResult({}), false],
			[withResult({ type: "object" }), false],
			[withResult({ type: "string" }), false],
		];
		expect(await Promise.all(cases.map(([edit]) => installed(edit)))).toEqual(
			cases.map(([, result]) => result),
		);
	}, 20_000);
});

describe("files from a container", () => {
	test("reads only a regular file of a limited size", () => {
		const base = directory();
		writeFileSync(join(base, "file"), "text");
		writeFileSync(join(base, "large"), Buffer.alloc(8 * 1024 * 1024 + 1));
		symlinkSync(join(base, "file"), join(base, "link"));
		expect(readStageFile(join(base, "file"))).toBe("text");
		for (const name of ["large", "link", ".", "absent"])
			expect(readStageFile(join(base, name))).toBeUndefined();
	});
});

describe("the SDK stage program", () => {
	const container = join(root, "scripts/release/published/container");
	/** Runs Python with the stage program imported. A machine without Python fails, never skips. */
	const python = async (code: string, args: string[] = [], timeoutMs = 20_000) => {
		const prelude = `import json, os, socket, sys, time\nfrom unittest.mock import patch\nsys.path.insert(0, ${JSON.stringify(container)})\nimport stage\n`;
		const result = await runChild("python3", ["-I", "-B", "-c", prelude + code, ...args], {
			env: { PATH: process.env.PATH ?? "" },
			timeoutMs,
			maxOutputBytes: 4 * 1024 * 1024,
		});
		expect(result).toMatchObject({ status: 0, stderr: "", timedOut: false });
		return JSON.parse(result.stdout);
	};
	const mountinfo = (...targets: string[]) =>
		targets.map((target, index) => `${index} 1 0:1 / ${target} rw - ext4 /dev/sda rw\n`).join("");
	const isolated = {
		uid: 1234,
		status: `Name:\tpython3\n${["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]
			.map((name) => `${name}:\t0000000000000000\n`)
			.join("")}NoNewPrivs:\t1\n`,
		mountinfo: mountinfo("/", "/proc", "/dev/shm", "/sys", "/etc/hosts", "/tmp", "/inputs"),
		interfaces: ["lo"],
		env: ["PATH", "HOME", "HOSTNAME", "LC_CTYPE"],
		docker_socket: false,
		writable: [] as string[],
		reachable: [] as string[],
	};

	test("names every way the client's surroundings can be open", async () => {
		const cases: [Partial<typeof isolated>, string[]][] = [
			[{}, []],
			[{ env: [...isolated.env, "GPG_KEY", "PYTHON_VERSION", "PYTHON_SHA256"] }, []],
			[{ env: [...isolated.env, "GOLANG_VERSION", "GOTOOLCHAIN", "GOPATH"] }, []],
			[{ env: [...isolated.env, "RUSTUP_HOME", "CARGO_HOME", "RUST_VERSION"] }, []],
			[{ env: [...isolated.env, "LANG"] }, ["environment"]],
			[{ uid: 0 }, ["root user"]],
			[{ status: isolated.status.replace("CapEff:\t0", "CapEff:\t1") }, ["capabilities"]],
			[{ status: isolated.status.replace("CapBnd", "Other") }, ["capabilities"]],
			[{ status: isolated.status.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0") }, ["new privileges"]],
			[{ mountinfo: isolated.mountinfo + mountinfo("/checkout") }, ["mounts"]],
			[{ mountinfo: mountinfo("/", "/proc") }, ["mounts"]],
			[{ interfaces: ["lo", "eth0"] }, ["network interfaces"]],
			[{ env: ["PATH", "GITHUB_TOKEN"] }, ["environment"]],
			[{ docker_socket: true }, ["Docker socket"]],
			[{ writable: ["/inputs"] }, ["writable inputs"]],
			[{ reachable: ["dns"] }, ["network access"]],
		];
		const found = await python(
			"print(json.dumps([stage.isolation_faults(found, ['/inputs']) for found in json.loads(sys.argv[1])]))",
			[JSON.stringify(cases.map(([change]) => ({ ...isolated, ...change })))],
		);
		expect(found).toEqual(cases.map(([, faults]) => faults));
	}, 20_000);

	// The probes are real here, but aim at a temporary directory and the loopback interface.
	test("probes writes, sockets and connections from inside", async () => {
		const base = directory();
		writeFileSync(join(base, "status"), "status text");
		writeFileSync(join(base, "mountinfo"), "mount text");
		const code = `
with stage.Stub([]) as stub:
    port = stub.server_port
    ask = lambda paths, socket, name: stage.inspect_surroundings(paths, process=sys.argv[1], sockets=(socket,), address=("127.0.0.1", port), name=name)
    opened = ask([sys.argv[1], "/absent"], sys.argv[1], "127.0.0.1")
lookup = socket.getaddrinfo
def without_resolver(host, *rest, **options):
    if host == "127.0.0.1":
        return lookup(host, *rest, **options)
    raise socket.gaierror("no resolver")
with patch.object(socket, "getaddrinfo", without_resolver):
    closed = ask(["/absent"], "/absent", "name.invalid.")
print(json.dumps([opened, closed]))`;
		const [open, closed] = await python(code, [base]);
		expect(open).toMatchObject({
			status: "status text",
			mountinfo: "mount text",
			docker_socket: true,
			writable: [base],
			reachable: ["tcp", "dns"],
		});
		expect(closed).toMatchObject({ docker_socket: false, writable: [], reachable: [] });
	}, 20_000);

	test("ends a command and its descendants on timeout and on excess output", async () => {
		const marker = join(directory(), "alive");
		const child = `(sleep 1; touch ${marker}) >/dev/null 2>&1 & `;
		const code = `
def run(script, timeout, limit=1000):
    started = time.monotonic()
    result = stage.run(["/bin/sh", "-c", script], "/", {"PATH": os.environ["PATH"]}, timeout, limit)
    return {**result, "seconds": time.monotonic() - started}
child = sys.argv[1]
print(json.dumps([
    run(child + "echo out; echo err >&2; exit 3", 10),
    run(child + "wait", 0.3),
    run(child + "yes", 10),
    run("exec >&- 2>&-; sleep 10", 0.3),
]))`;
		const [finished, late, loud, silent] = await python(code, [child]);
		expect(finished).toMatchObject({ status: 3, stdout: "out\n", stderr: "err\n" });
		expect(late).toMatchObject({ status: null, timedOut: true, truncated: false });
		expect(loud).toMatchObject({ status: null, timedOut: false, truncated: true });
		expect(loud.stdout.length).toBeLessThanOrEqual(1000);
		expect(silent).toMatchObject({ status: null, timedOut: true });
		for (const { seconds } of [finished, late, loud, silent]) expect(seconds).toBeLessThan(5);
		await Bun.sleep(1200);
		expect(existsSync(marker)).toBe(false);
	}, 20_000);

	const request = (
		commands: { id: string; argv: string[]; env?: Record<string, string> }[],
		isolation: unknown = false,
	) => {
		const path = join(directory(), "request.json");
		const env = { PATH: process.env.PATH ?? "" };
		writeFileSync(
			path,
			JSON.stringify({
				isolation,
				responses: contract.responses,
				commands: commands.map((command) => ({ cwd: "/", env, timeoutMs: 10_000, ...command })),
			}),
		);
		return path;
	};
	const stage = (path: string, env: Record<string, string> = {}) =>
		runChild("python3", ["-I", "-B", join(container, "stage.py"), path], {
			env: { PATH: process.env.PATH ?? "", ...env },
			timeoutMs: 20_000,
			maxOutputBytes: 4 * 1024 * 1024,
		});

	test("stages without contract responses run without a stub", async () => {
		const path = request([{ id: "install", argv: ["/bin/echo", "installed"] }]);
		const input = JSON.parse(readFileSync(path, "utf8"));
		writeFileSync(path, JSON.stringify({ ...input, responses: [] }));
		const outcome = await python(
			`
with patch.object(stage, "Stub", side_effect=AssertionError):
    print(json.dumps(stage.main(sys.argv[1])))`,
			[path],
		);
		expect(outcome).toMatchObject({
			ok: true,
			value: { commands: { install: { status: 0 } }, requests: [] },
		});
	}, 20_000);

	test("runs the commands in order, stops at a failure and gives each only its own environment", async () => {
		const result = await stage(
			request([
				{ id: "first", argv: ["/usr/bin/env"] },
				{ id: "second", argv: ["/bin/sh", "-c", "exit 4"] },
				{ id: "third", argv: ["/bin/sh", "-c", "exit 0"] },
			]),
			{ GITHUB_TOKEN: "secret-token" },
		);
		const { ok, value } = JSON.parse(result.stdout);
		expect(ok).toBe(true);
		expect(Object.keys(value.commands)).toEqual(["first", "second"]);
		expect(value.commands.second.status).toBe(4);
		expect(value.commands.first.stdout).toContain("PATH=");
		expect(result.stdout).not.toContain("secret-token");
	}, 20_000);

	test("answers from the corpus, records each request and gives an extra one no decision", async () => {
		const send = `
import json, sys, urllib.request
for _ in range(4):
    request = urllib.request.Request(sys.argv[1] + "/path?q=1", b'{"sent":true}', {"X-Sent": "yes"})
    try:
        with urllib.request.urlopen(request) as response: print(response.status, len(response.read()))
    except urllib.error.HTTPError as error: print(error.code, len(error.read()))`;
		const result = await stage(
			request([{ id: "client", argv: ["python3", "-I", "-c", send, "{stub}"] }]),
		);
		const { value } = JSON.parse(result.stdout);
		expect(value.commands.client.stdout.trim().split("\n")).toEqual([
			...contract.responses.map(({ body }) => `200 ${Buffer.byteLength(body)}`),
			"500 0",
		]);
		expect(value.requests).toHaveLength(4);
		expect(value.requests[0]).toMatchObject({
			method: "POST",
			path: "/path?q=1",
			body: { sent: true },
		});
		expect(value.requests[0].headers).toContainEqual(["x-sent", "yes"]);
	}, 20_000);

	test("checks the raw target and duplicate decoded names in requests to the real stub", async () => {
		const { path, body: expected } = at(contract.cases, 0).request;
		const body = JSON.stringify(expected);
		const reordered = JSON.stringify(
			Object.fromEntries(Object.entries(expected as object).reverse()),
		);
		const duplicate = body.replace('"contract":', '"contract":"other","contract":');
		const escaped = body.replace('"contract":', '"contr\\u0061ct":"other","contract":');
		const nested = body.replace('"id":', '"id":"other","id":');
		const requests = await python(
			`
from http.client import HTTPConnection
with stage.Stub([]) as stub:
    for path, body in json.loads(sys.argv[1]):
        client = HTTPConnection("127.0.0.1", stub.server_port)
        client.request("POST", path, body, json.loads(sys.argv[2]))
        client.getresponse().read()
        client.close()
    print(json.dumps(stub.requests))`,
			[
				JSON.stringify([
					[path, reordered],
					[`/${path}`, body],
					[path, duplicate],
					[path, escaped],
					[path, nested],
					[path, "{"],
					[path, "NaN"],
				]),
				JSON.stringify(contract.headers),
			],
		);
		const check = (index: number) =>
			checkContract(contract, {
				commands: { client: succeeded(goodOutput()) },
				requests: [at(requests, index), ...goodRequests().slice(1)],
			});
		check(0);
		expect(requests[1].path).toBe(`/${path}`);
		for (const index of [1, 2, 3, 4, 5, 6])
			expect(() => check(index)).toThrow("SDK_CONTRACT_FAILED");
	}, 20_000);

	test("counts a fourth request even when the HTTP server rejects it before dispatch", async () => {
		const results = await python(
			String.raw`
from http.client import HTTPConnection
contract = json.loads(sys.argv[1])
results = []
for line in [b"TRACE /extra HTTP/1.1", b"POST /extra bad HTTP/1.1"]:
    with stage.Stub(contract["responses"]) as stub:
        client = HTTPConnection("127.0.0.1", stub.server_port, timeout=5)
        for case in contract["cases"]:
            request = case["request"]
            client.request("POST", request["path"], json.dumps(request["body"]), contract["headers"])
            client.getresponse().read()
        client.close()
        with socket.create_connection(stub.server_address, timeout=5) as conn:
            conn.sendall(line + b"\r\nHost: localhost\r\n\r\n")
            with conn.makefile("rb") as response:
                status = int(response.readline().split()[1])
                response.read()
        results.append([status, stub.requests])
print(json.dumps(results))`,
			[JSON.stringify(contract)],
		);
		expect(results.map(([status]: [number]) => status)).toEqual([501, 400]);
		const commands = { client: succeeded(goodOutput()) };
		for (const [, requests] of results) {
			checkContract(contract, { commands, requests: requests.slice(0, 3) });
			expect(requests).toHaveLength(4);
			expect(() => checkContract(contract, { commands, requests })).toThrow("SDK_CONTRACT_FAILED");
		}
	}, 20_000);

	test("drains accepted and queued connections before reporting the client requests", async () => {
		const results = await python(
			String.raw`
from http.client import HTTPConnection
from threading import Event
contract = json.loads(sys.argv[2])
def exercise(mode):
    entered, release = Event(), Event()
    parse = stage.Handler.parse_request
    def delayed(handler):
        if handler.raw_requestline.startswith(b"TRACE"):
            entered.set()
            if mode == "timeout":
                raise socket.timeout("private handler timeout")
            if mode == "error":
                raise OSError("private handler error")
            assert release.wait(5)
        return parse(handler)
    end_headers = stage.Handler.end_headers
    def reply(handler):
        if mode == "closed" and handler.command == "TRACE":
            # Make the write failure deterministic even when the kernel buffers the reply.
            raise BrokenPipeError
        end_headers(handler)
    close = stage.Stub.server_close
    def closing(stub):
        close(stub)
        if mode == "accepted":
            release.set()
    def client(commands, url):
        address = ("127.0.0.1", int(url.split(":")[-1]))
        connection = HTTPConnection(*address, timeout=5)
        for case in contract["cases"]:
            req = case["request"]
            connection.request("POST", req["path"], json.dumps(req["body"]), contract["headers"])
            connection.getresponse().read()
        connection.close()
        if mode in ("queued", "unused", "closed"):
            # Freeze the accept loop while the listening socket can still receive a connection.
            stub.shutdown()
            release.set()
        extra.connect(address)
        if mode != "unused":
            extra.sendall(b"TRACE /extra HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        if mode == "closed":
            extra.close()
        else:
            extra.shutdown(socket.SHUT_WR)
        if mode in ("accepted", "stalled", "error", "timeout"):
            assert entered.wait(5)
        return json.loads(sys.argv[3])
    stub = stage.Stub(contract["responses"])
    if mode == "stalled":
        stub.drain_seconds = 0.1
    with socket.socket() as extra, patch.object(stage, "Stub", return_value=stub), \
            patch.object(stage, "run_commands", client), patch.object(stage.Handler, "parse_request", delayed), \
            patch.object(stage.Handler, "end_headers", reply), \
            patch.object(stub, "server_close", lambda: closing(stub)):
        extra.settimeout(5)
        try:
            return stage.main(sys.argv[1])
        finally:
            release.set()
            if entered.is_set() and mode not in ("error", "closed", "timeout"):
                with extra.makefile("rb") as response:
                    response.read()
print(json.dumps([exercise(mode) for mode in ("accepted", "queued", "unused", "stalled", "error", "closed", "timeout")]))`,
			[request([]), JSON.stringify(contract), JSON.stringify({ client: succeeded(goodOutput()) })],
		);
		const [accepted, queued, unused, stalled, failed, closed, timedOut] = results;
		checkContract(contract, unused.value);
		for (const { value } of [accepted, queued, closed]) {
			expect(value?.requests).toHaveLength(4);
			expect(value.requests[3]).toEqual({ error: 501 });
			expect(() => checkContract(contract, value)).toThrow("SDK_CONTRACT_FAILED");
		}
		expect(closed.value.stubError).toBe("STAGE_CRASHED");
		expect(stalled.value.stubError).toBe("STAGE_TIMEOUT");
		expect(failed.value.stubError).toBe("STAGE_CRASHED");
		expect(timedOut.value.requests).toHaveLength(3);
		expect(timedOut.value.stubError).toBe("STAGE_TIMEOUT");
		for (const { value } of [stalled, failed, timedOut]) {
			expect(reasonOf(() => checkContract(contract, value))).toBe(value.stubError);
			for (const change of [{ status: 1 }, { status: null, truncated: true }]) {
				const commands = { client: succeeded(goodOutput(), change) };
				expect(reasonOf(() => checkContract(contract, { ...value, commands }))).toBe(
					"SDK_CONTRACT_FAILED",
				);
			}
		}
	}, 20_000);

	test("records a real socket timeout while reading an unfinished header", async () => {
		const value = await python(
			String.raw`
def client(commands, url):
    address = ("127.0.0.1", int(url.split(":")[-1]))
    with socket.create_connection(address, timeout=5) as conn:
        conn.sendall(b"TRACE /extra HTTP/1.1\r\nHost: local")
        # Wait for the handler to close the connection without completing the header.
        assert conn.recv(1) == b""
    return json.loads(sys.argv[2])
with patch.object(stage.Handler, "timeout", 0.15), patch.object(stage, "run_commands", client):
    print(json.dumps(stage.main(sys.argv[1])["value"]))`,
			[request([]), JSON.stringify({ client: succeeded(goodOutput()) })],
		);
		expect(value.requests).toEqual([]);
		expect(value.stubError).toBe("STAGE_TIMEOUT");
		expect(reasonOf(() => checkContract(contract, value))).toBe("STAGE_TIMEOUT");
	}, 20_000);

	test("a broken stub reply is inconclusive with the real Python client", async () => {
		const path = request([
			{
				id: "client",
				argv: [
					"python3",
					"-B",
					join(root, "scripts/release/published/consumer/python/main.py"),
					"{stub}",
					...contract.args,
				],
				env: { PATH: process.env.PATH ?? "", PYTHONPATH: join(root, "sdks/python/src") },
			},
		]);
		const results = await python(
			`
results = []
for error in (ConnectionResetError, socket.timeout):
    with patch.object(stage.Handler, "end_headers", side_effect=error):
        results.append(stage.main(sys.argv[1]))
print(json.dumps(results))`,
			[path],
		);
		for (const [index, reason] of ["STAGE_CRASHED", "STAGE_TIMEOUT"].entries()) {
			const { value } = results[index];
			expect(value.requests).toHaveLength(3);
			expect(value.commands.client).toMatchObject({
				status: 0,
				stdout: "unavailable other refuse\n".repeat(3),
			});
			expect(value.stubError).toBe(reason);
			expect(reasonOf(() => checkContract(contract, value))).toBe(reason);
		}
	}, 20_000);

	test("keeps a failed or output-limited client result when the reply resets", async () => {
		const client = String.raw`
import json, sys
from http.client import HTTPConnection
client = HTTPConnection("127.0.0.1", int(sys.argv[1].split(":")[-1]), timeout=5)
contract = json.loads(sys.argv[3])
req = contract["cases"][0]["request"]
client.request("POST", req["path"], json.dumps(req["body"]), contract["headers"])
assert not client.sock.recv(1)
client.close()
if sys.argv[2] == "loud":
    print("x" * 10000)
sys.exit(1)`;
		const paths = ["failed", "loud"].map((mode) =>
			request([
				{
					id: "client",
					argv: ["python3", "-I", "-c", client, "{stub}", mode, JSON.stringify(contract)],
				},
			]),
		);
		const results = await python(
			`
from functools import partial
with patch.object(stage.Handler, "end_headers", side_effect=ConnectionResetError), patch.object(stage, "run", partial(stage.run, max_output=1024)):
    print(json.dumps([stage.main(path) for path in sys.argv[1:]]))`,
			paths,
		);
		expect(results[0].value.commands.client.status).toBe(1);
		expect(results[1].value.commands.client.truncated).toBe(true);
		for (const { value } of results) {
			expect(value.stubError).toBe("STAGE_CRASHED");
			expect(value.requests).toHaveLength(1);
			const commands = { client: succeeded(goodOutput()) };
			expect(reasonOf(() => checkContract(contract, { ...value, commands }))).toBe("STAGE_CRASHED");
			expect(reasonOf(() => checkContract(contract, value))).toBe("SDK_CONTRACT_FAILED");
		}
	}, 20_000);

	test("a short body cannot match even when the bytes received form valid JSON", async () => {
		const requests = await python(String.raw`
with stage.Stub([]) as stub:
    with socket.create_connection(stub.server_address, timeout=5) as conn:
        conn.sendall(b"POST / HTTP/1.1\r\nContent-Length: 3\r\nConnection: close\r\n\r\n{}")
        conn.shutdown(socket.SHUT_WR)
        with conn.makefile("rb") as response:
            response.read()
    print(json.dumps(stub.requests))`);
		expect(requests).toEqual([null]);
		const commands = { client: succeeded(goodOutput()) };
		expect(reasonOf(() => checkContract(contract, { commands, requests }))).toBe(
			"SDK_CONTRACT_FAILED",
		);
		const killed = { client: succeeded("", { timedOut: true, status: null }) };
		expect(reasonOf(() => checkContract(contract, { commands: killed, requests }))).toBe(
			"STAGE_TIMEOUT",
		);
	}, 20_000);

	test("runs the Python program against this checkout's client", async () => {
		// Exercise the real client in core even when only the driver changes.
		const result = await runChild(
			process.execPath,
			[join(root, "sdks/tests/published-consumer.ts"), "python"],
			{
				env: { PATH: process.env.PATH ?? "" },
				timeoutMs: 20_000,
				maxOutputBytes: 64 * 1024,
			},
		);
		expect(result).toMatchObject({ status: 0, stderr: "" });
	}, 20_000);

	/** This test is not in a container, so nothing here may run the real probes on the machine. */
	const isolatedRequest = (marker: string) =>
		request([{ id: "client", argv: ["/usr/bin/touch", marker] }], {
			mounts: ["/inputs"],
			readOnly: ["/inputs"],
		});

	test("asks about the root, the inputs and the internet, and runs nothing when they are open", async () => {
		const base = directory();
		const marker = join(base, "ran");
		writeFileSync(join(base, "status"), isolated.status);
		writeFileSync(join(base, "mountinfo"), isolated.mountinfo);
		const code = `
asked = []
def answer(kind):
    return lambda target: asked.append([kind, target]) or True
inspect = stage.inspect_surroundings
with patch.multiple(
    stage,
    can_write=answer("write"),
    connects=answer("tcp"),
    resolves=answer("dns"),
    inspect_surroundings=lambda paths: inspect(paths, process=sys.argv[2]),
):
    print(json.dumps([stage.main(sys.argv[1]), asked]))`;
		const [outcome, asked] = await python(code, [isolatedRequest(marker), base]);
		expect(outcome).toEqual({ ok: false, reason: "ISOLATION_UNPROVEN" });
		expect(asked).toEqual([
			["write", "/"],
			["write", "/inputs"],
			["tcp", ["1.1.1.1", 443]],
			["dns", "github.com"],
		]);
		expect(existsSync(marker)).toBe(false);
	}, 20_000);

	test("runs the commands once the isolation is proven", async () => {
		const marker = join(directory(), "ran");
		const code = `
with patch.object(stage, "inspect_surroundings", lambda paths: json.loads(sys.argv[2])):
    print(json.dumps(stage.main(sys.argv[1])))`;
		const args = [isolatedRequest(marker), JSON.stringify(isolated)];
		expect(await python(code, args)).toMatchObject({
			ok: true,
			value: { commands: { client: { status: 0 } } },
		});
		expect(existsSync(marker)).toBe(true);
	}, 20_000);

	test("hides the text of an unexpected error", async () => {
		const crashed = await stage("/absent/secret-name");
		expect(JSON.parse(crashed.stdout)).toEqual({ ok: false, reason: "STAGE_CRASHED" });
		expect(crashed.stdout + crashed.stderr).not.toContain("secret-name");
	}, 20_000);
});

describe("an SDK check run", () => {
	const id = "d".repeat(64);
	const done = (stdout = "", change: Partial<ChildResult> = {}): ChildResult => ({
		...succeeded(stdout),
		signal: null,
		...change,
	});

	function rehearsal(
		options: Changes & {
			records?: Record<string, unknown>;
			respond?: (url: string) => Response | undefined | Promise<Response | undefined>;
			docker?: (
				args: readonly string[],
			) => ChildResult | undefined | Promise<ChildResult | undefined>;
			other?: Execute;
			host?: Partial<Host>;
		} = {},
	) {
		const scratch = directory();
		const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
		const stages: FakeStage[] = [];
		const urls: string[] = [];
		let containers = 1;
		let interrupt = () => {};
		const execute: Execute = async (command, args, settings) => {
			if (command !== "docker")
				return options.other
					? options.other(command, args, settings)
					: done(args[0] === "rev-parse" ? "a".repeat(40) : "");
			calls.push({ args, env: settings.env });
			const answer = await options.docker?.(args);
			if (settings.signal?.aborted) throw settings.signal.reason;
			if (answer) return answer;
			if (args[0] === "context") return done("unix:///var/run/docker.sock\n");
			if (args[0] === "version") return done("linux\n");
			if (args[0] === "ps") return done(containers > 0 ? `${id}\n` : "");
			if (args[0] === "rm") containers = 0;
			return (
				runSdkStage(args, {
					...options,
					stage: (stage) => {
						stages.push(stage);
						return options.stage?.(stage);
					},
				}) ?? done()
			);
		};
		const host: Host = {
			root,
			platform: "linux",
			bun: Bun.version,
			uid: 1234,
			gid: 1234,
			env: {
				PATH: "/bin",
				HOME: "/home/operator",
				GITHUB_TOKEN: "secret-token",
				GOPROXY: "https://proxy.example.com",
				CARGO_REGISTRY_TOKEN: "secret-token",
			},
			temporary: scratch,
			freeBytes: () => 100 * 1024 ** 3,
			execute,
			fetch: async (url) => {
				urls.push(url);
				return (
					(await options.respond?.(url)) ??
					respondFrom(options.records ?? githubRecords(), url) ??
					new Response(null, { status: 418 })
				);
			},
			delay: async () => {},
			npm: { version: "0.0.0", integrity: "" },
			timeoutMs: 60_000,
			onInterrupt: (stop) => {
				interrupt = stop;
				return () => {};
			},
			...options.host,
		};
		return {
			host,
			run: () => verifyPublished(["--only", "sdks", "--sdk-version", VERSION], host),
			scratch,
			calls,
			stages,
			urls,
			interrupt: () => interrupt(),
		};
	}
	const named = (stages: FakeStage[], client: string, script: string) => {
		const stage = stages.find((entry) => entry.client === client && entry.script === script);
		if (!stage) throw new Error(`No ${client} ${script} stage`);
		return stage;
	};
	const mounts = ({ args }: FakeStage) => args.filter((arg) => arg.startsWith("--mount="));

	test("passes all three clients, reports what it tested and leaves nothing behind", async () => {
		const { run, scratch, calls, stages, urls } = rehearsal();
		const report = await run();
		expect(report.failures).toEqual([]);
		expect(report).toMatchObject({
			ecosystem: "sdks",
			exitCode: 0,
			results: { sdks: 0 },
			diskUsedBytes: 0,
			sdk: {
				version: VERSION,
				commit: COMMIT,
				go: GO_SUMS,
				rust: { dependencies: [`tokio@${TOKIO_VERSION} sha256:${"e".repeat(64)}`] },
			},
		});
		expect(report).not.toContainAnyKeys(["npm", "node", "packages", "excluded"]);
		expect(Object.keys(report.sdk?.assets ?? {}).sort()).toEqual(
			Object.values(assetNames(VERSION)).sort(),
		);
		expect(report.phases.every(({ result }) => result === "passed")).toBe(true);
		expect(stages.map(({ client, script }) => `${client} ${script}`).sort()).toEqual([
			"go acquire",
			"go execute",
			"go install",
			"python execute",
			"python install",
			"release install",
			"rust acquire",
			"rust execute",
			"rust install",
		]);
		expect(readdirSync(scratch)).toEqual([]);
		const origins = new Set(urls.map((url) => new URL(url).origin));
		expect(origins).toEqual(new Set([new URL(API).origin, STORAGE]));
		const text = JSON.stringify([calls, stages, report]);
		for (const secret of ["secret-token", "proxy.example.com", SIGNATURE])
			expect(text).not.toContain(secret);
		expect(JSON.stringify(report)).not.toContain(scratch);
	});

	test("gives a network only to acquisition, and pins and confines every container", async () => {
		const { run, stages } = rehearsal();
		await run();
		for (const { client, script, args, request } of stages) {
			expect(args).toContain(`--network=${script === "acquire" ? "bridge" : "none"}`);
			for (const flag of ["--read-only", "--cap-drop=ALL", "--pull=never", "--user=1234:1234"])
				expect(args).toContain(flag);
			expect(args).toContain(RUNTIMES[client === "release" ? "python" : (client as "go")].image);
			// The stage itself proves the isolation, except where it must have a network.
			if (script === "acquire") expect(request.isolation).toBe(false);
			else
				expect(request.isolation).toMatchObject({ readOnly: expect.arrayContaining(["/inputs"]) });
		}
		// A network stage only downloads. It never builds, installs or runs the client.
		expect(
			stages
				.filter(({ script }) => script === "acquire")
				.flatMap(({ request }) => request.commands.map(({ argv }) => argv.slice(0, 3).join(" ")))
				.sort(),
		).toEqual([
			"cargo --version",
			"cargo fetch --target",
			"cp -R /inputs/consumer",
			"go env -json",
			"go mod download",
		]);
	});

	test("gives each client fresh storage, only the wheel's directory, and never the checkout", async () => {
		const { run, stages, host } = rehearsal();
		await run();
		const all = stages.flatMap(mounts);
		expect(all.join("\n")).not.toContain(host.root);
		const writable = all.filter((mount) => !mount.endsWith(",readonly"));
		expect(writable).toHaveLength(5);
		expect(new Set(writable).size).toBe(5);
		const targets = (client: string, script: string) =>
			mounts(named(stages, client, script)).map((mount) => mount.replace(/.*target=/, ""));
		expect(targets("release", "install")).toEqual(["/inputs,readonly", "/assets,readonly"]);
		expect(targets("python", "install")).toEqual([
			"/inputs,readonly",
			"/assets,readonly",
			"/consumer",
		]);
		for (const client of ["go", "rust"]) {
			expect(targets(client, "acquire")).toEqual(["/inputs,readonly", "/work"]);
			expect(targets(client, "install")).toEqual([
				"/inputs,readonly",
				"/work,readonly",
				"/consumer",
			]);
		}
		for (const client of CLIENTS)
			expect(targets(client, "execute")).toEqual(["/inputs,readonly", "/consumer,readonly"]);
	});

	test("shows the release tool exactly the five assets, and the clients the same cases", async () => {
		let listed: string[] = [];
		const { run, stages } = rehearsal({
			stage: ({ client, source }) => {
				if (client === "release") listed = readdirSync(source("/assets")).sort();
				return undefined;
			},
		});
		await run();
		expect(listed).toEqual(Object.values(assetNames(VERSION)).sort());
		const [verify] = named(stages, "release", "install").request.commands;
		expect(verify?.argv.slice(4)).toEqual([
			"verify",
			"--version",
			VERSION,
			"--commit",
			COMMIT,
			"--output",
			"/assets",
		]);
		const clients = CLIENTS.map((client) => named(stages, client, "execute").request);
		for (const { commands, responses } of clients) {
			expect(responses).toEqual(contract.responses);
			expect(commands.at(-1)?.argv.slice(-9)).toEqual(["{stub}", ...contract.args]);
			expect(Object.keys(commands.at(-1)?.env ?? {}).sort()).toEqual(["HOME", "PATH"]);
		}
	});

	test("builds offline from the verified downloads and nothing else", async () => {
		const files: Record<string, string> = {};
		const { run, stages } = rehearsal({
			stage: ({ client, script, source }) => {
				if (script === "install" && client !== "python" && client !== "release")
					for (const name of ["go.mod", "go.sum", "Cargo.lock"]) {
						const path = join(source("/inputs"), "consumer", name);
						if (existsSync(path)) files[name] = readFileSync(path, "utf8");
					}
				return undefined;
			},
		});
		await run();
		const go = named(stages, "go", "install").request.commands;
		for (const { env } of go)
			expect(env).toMatchObject({
				GOPROXY: "off",
				GOFLAGS: "-mod=readonly",
				GOWORK: "off",
				GOENV: "off",
				GOTOOLCHAIN: "local",
			});
		expect(files["go.mod"]).toContain(`require ${GO_MODULE} v${VERSION}\n`);
		expect(files["go.mod"]).not.toContain("replace");
		expect(files["go.sum"]).toContain(GO_SUMS.sum);
		expect(files["go.sum"]).toContain(GO_SUMS.goModSum);
		expect(files["Cargo.lock"]).toBe(cargoLock());
		const [build] = named(stages, "rust", "install").request.commands;
		expect(build?.argv).toEqual(["cargo", "build", "--frozen", "--target-dir", "/consumer/target"]);
		const pip = named(stages, "python", "install").request.commands[1]?.argv;
		for (const flag of ["--no-index", "--no-deps", "--only-binary=:all:"])
			expect(pip).toContain(flag);
		expect(pip?.at(-1)).toBe(`/assets/${assetNames(VERSION).wheel}`);
	});

	test("reads Go and Cargo sources directly, without the caller's settings", async () => {
		const { run, stages } = rehearsal();
		await run();
		for (const client of ["go", "rust"]) {
			const download = named(stages, client, "acquire").request.commands.at(-1);
			expect(download?.env).toMatchObject({
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
				GIT_ALLOW_PROTOCOL: "https",
			});
		}
		const [, download] = named(stages, "go", "acquire").request.commands;
		expect(download?.env).toMatchObject({ ...GO_SETTINGS, GOENV: "off" });
		expect(download?.argv.at(-1)).toBe(`${GO_MODULE}@v${VERSION}`);
	});

	test("reports an unpublished version with its own exit code, before any container", async () => {
		const { "": repository } = githubRecords();
		const { run, calls } = rehearsal({ records: { "": repository } });
		expect(await run()).toMatchObject({
			exitCode: 3,
			results: { sdks: 3 },
			failures: [{ consumer: "sdks", reason: "SDK_UNPUBLISHED" }],
		});
		expect(calls.some(({ args }) => args[0] === "run" || args[0] === "pull")).toBe(false);
	});

	test("runs no client when the assets or an image fail", async () => {
		const cases: [Reason, ExitCode, Parameters<typeof rehearsal>[0]][] = [
			[
				"SDK_ASSET_MISMATCH",
				1,
				{ respond: (url) => (url.startsWith(STORAGE) ? new Response("other") : undefined) },
			],
			[
				"SDK_ASSET_MISMATCH",
				1,
				{
					command: ({ client }) =>
						client === "release" ? succeeded("", { status: 1 }) : undefined,
				},
			],
			[
				"IMAGE_UNAVAILABLE",
				2,
				{
					docker: ([name, , , , image]) =>
						(name === "image" && image === RUNTIMES.rust.image) || name === "pull"
							? done("", { status: 1 })
							: undefined,
				},
			],
		];
		for (const [reason, exitCode, options] of cases) {
			const { run, stages, scratch } = rehearsal(options);
			expect(await run()).toMatchObject({ exitCode, failures: [{ consumer: "sdks", reason }] });
			expect(stages.filter(({ client }) => client !== "release")).toEqual([]);
			expect(readdirSync(scratch)).toEqual([]);
		}
	});

	test("finishes every download before cleanup, and reports a definite failure first", async () => {
		const names = Object.values(assetNames(VERSION));
		for (const late of ORDERS) {
			let written: string[] = [];
			const check = rehearsal({
				respond: async (url) => {
					if (!url.startsWith(STORAGE)) return undefined;
					// The first asset is rate limited and the last one has other bytes.
					const id = new URL(url).pathname.slice(1);
					const answer = { 1: "unreadable", 5: "definite" }[id];
					// The good downloads outlast both failures.
					await Bun.sleep(answer === undefined ? 5 * LATE_MS : answer === late ? LATE_MS : 0);
					if (answer === undefined) return undefined;
					return answer === "definite" ? new Response("other") : status(429);
				},
				docker: ([name]) => {
					const [run = ""] = name === "ps" ? readdirSync(check.scratch) : [];
					if (run) written = readdirSync(join(check.scratch, run, "sdk-assets"));
					return undefined;
				},
			});
			expect(await check.run()).toMatchObject({
				exitCode: 1,
				failures: [{ consumer: "sdks", reason: "SDK_ASSET_MISMATCH", subject: at(names, 4) }],
			});
			expect(written.sort()).toEqual(names.slice(1, 4).sort());
			expect(readdirSync(check.scratch)).toEqual([]);
		}
	});

	test("finishes every image pull before cleanup", async () => {
		const finished: string[] = [];
		let atCleanup: string[] | undefined;
		const { run, stages, scratch } = rehearsal({
			docker: async ([name, , image = ""]) => {
				if (name === "image") return done("", { status: 1 });
				if (name === "ps") atCleanup ??= [...finished];
				if (name !== "pull") return undefined;
				if (image === RUNTIMES.python.image) return done("", { status: 1 });
				await Bun.sleep(LATE_MS);
				finished.push(image);
				return done();
			},
		});
		expect(await run()).toMatchObject({
			exitCode: 2,
			failures: [{ consumer: "sdks", reason: "IMAGE_UNAVAILABLE" }],
		});
		expect(atCleanup?.sort()).toEqual([RUNTIMES.go.image, RUNTIMES.rust.image].sort());
		expect(stages).toEqual([]);
		expect(readdirSync(scratch)).toEqual([]);
	});

	test("reports each client's own failure, and finishes the others", async () => {
		const failed = succeeded("", { status: 1 });
		const cases: [string, Reason, CommandResult?][] = [
			["python environment", "SDK_INSTALL_FAILED"],
			["python install", "SDK_INSTALL_FAILED"],
			["python installed", "SDK_INSTALL_FAILED"],
			["go settings", "TOOL_SETTINGS_MISMATCH"],
			["go download", "GO_MODULE_UNAVAILABLE"],
			["go verify", "GO_CHECKSUM_MISMATCH"],
			["go build", "SDK_INSTALL_FAILED"],
			["go version", "SDK_INSTALL_FAILED"],
			["rust version", "TOOL_VERSION_MISMATCH"],
			["rust version", "TOOL_VERSION_MISMATCH", succeeded("cargo 1.95.0 (x)\n")],
			["rust fetch", "RUST_FETCH_FAILED"],
			[
				"rust fetch",
				"RUST_CHECKSUM_MISMATCH",
				{ ...failed, stderr: "error: failed to verify the checksum of `tokio`" },
			],
			["rust build", "SDK_INSTALL_FAILED"],
			...CLIENTS.flatMap((client): [string, Reason, CommandResult?][] => [
				[`${client} client`, "SDK_CONTRACT_FAILED"],
				[`${client} client`, "SDK_CONTRACT_FAILED", succeeded("allowed\n")],
				[`${client} client`, "STAGE_TIMEOUT", { ...failed, status: null, timedOut: true }],
			]),
		];
		await Promise.all(
			cases.map(async ([step, reason, result = failed]) => {
				const { run, stages } = rehearsal({
					command: ({ client }, command) => (`${client} ${command}` === step ? result : undefined),
				});
				const report = await run();
				const consumer = step.split(" ")[0] ?? "";
				expect({ step, failures: report.failures }).toEqual({
					step,
					failures: [expect.objectContaining({ consumer, reason })],
				});
				expect(report.exitCode).toBe(REASONS[reason]);
				for (const other of CLIENTS) if (other !== consumer) named(stages, other, "execute");
			}),
		);
	});

	test("never builds a client whose evidence is missing or wrong", async () => {
		const cases: [string, Reason, Changes][] = [
			[
				"go",
				"GO_CHECKSUM_UNPROVEN",
				// Go reported sums, but there is no record from the checksum database.
				{
					command: ({ client }, command) =>
						client === "go" && command === "download"
							? succeeded(JSON.stringify(goRecord()))
							: undefined,
				},
			],
			[
				"go",
				"GO_ORIGIN_MISMATCH",
				{
					command: ({ client }, command) =>
						client === "go" && command === "download"
							? succeeded(JSON.stringify(goRecord("d".repeat(40))))
							: undefined,
				},
			],
			[
				"rust",
				"RUST_LOCK_INVALID",
				{
					command: ({ client }, command) =>
						client === "rust" && command === "fetch" ? succeeded() : undefined,
				},
			],
		];
		for (const [consumer, reason, changes] of cases) {
			const { run, stages } = rehearsal(changes);
			const report = await run();
			expect(report.failures).toMatchObject([{ consumer, reason }]);
			expect(
				stages.filter(({ client }) => client === consumer).map(({ script }) => script),
			).toEqual(["acquire"]);
		}
	});

	test("reports a definite failure over an inconclusive one", async () => {
		const { run } = rehearsal({
			command: ({ client }, command) =>
				client === "go" && command === "download"
					? succeeded("", { status: 1 })
					: client === "rust" && command === "build"
						? succeeded("", { status: 1 })
						: undefined,
		});
		const report = await run();
		expect(report.failures.map(({ reason }) => REASONS[reason]).sort()).toEqual([1, 2]);
		expect(report).toMatchObject({ exitCode: 1, results: { sdks: 1 } });
	});

	test("is inconclusive when a container breaks or its isolation is not proven", async () => {
		const answers: [ChildResult, Reason][] = [
			[done('{"ok":false,"reason":"ISOLATION_UNPROVEN"}'), "ISOLATION_UNPROVEN"],
			[done("", { status: 137 }), "STAGE_CRASHED"],
			[done("", { status: null, timedOut: true }), "STAGE_TIMEOUT"],
			[done('{"ok":true,"value":null}'), "STAGE_CRASHED"],
		];
		for (const client of CLIENTS)
			for (const [answer, reason] of answers) {
				const { run } = rehearsal({
					stage: (stage) =>
						stage.client === client && stage.script === "execute" ? answer : undefined,
				});
				expect(await run()).toMatchObject({
					exitCode: 2,
					failures: [{ consumer: client, reason }],
				});
			}
	});

	test("cleans up after an interruption, and needs enough free disk", async () => {
		const stopped = rehearsal({
			docker: ([name]) => {
				if (name === "run") stopped.interrupt();
				return undefined;
			},
		});
		expect(await stopped.run()).toMatchObject({
			exitCode: 2,
			failures: [{ reason: "INTERRUPTED" }],
		});
		expect(stopped.calls.some(({ args }) => args[0] === "rm")).toBe(true);
		expect(readdirSync(stopped.scratch)).toEqual([]);
		const full = rehearsal({ host: { freeBytes: () => 5 * 1024 ** 3 } });
		expect(await full.run()).toMatchObject({ exitCode: 2, failures: [{ reason: "DISK_LOW" }] });
		expect(full.urls).toEqual([]);
	});

	describe("the local rehearsal", () => {
		test("the host checks disk space and releases both interrupt handlers", () => {
			const host = currentHost(root);
			expect(host.root).toBe(root);
			expect(host.execute).toBe(runChild);
			expect(host.timeoutMs).toBe(20 * 60_000);
			expect(host.freeBytes(directory())).toBeGreaterThan(0);
			const stop = () => {};
			const release = host.onInterrupt(stop);
			try {
				expect(process.listeners("SIGINT")).toContain(stop);
				expect(process.listeners("SIGTERM")).toContain(stop);
			} finally {
				release();
			}
			expect(process.listeners("SIGINT")).not.toContain(stop);
			expect(process.listeners("SIGTERM")).not.toContain(stop);
		});

		test("the CLI requires one directory and marks a failed rehearsal as local", async () => {
			// No git on PATH, so even a Linux host must stop before Docker discovery.
			const empty = directory();
			const cli = (...args: string[]) =>
				runChild(
					process.execPath,
					[join(root, "tests/published-consumers/rehearse-sdks.ts"), ...args],
					{
						env: { PATH: empty },
						timeoutMs: 10_000,
						maxOutputBytes: 16_384,
					},
				);
			for (const args of [[], [empty, empty]]) {
				const usage = await cli(...args);
				expect(usage.status).toBe(1);
				expect(usage.stderr).toContain("Usage:");
				expect(usage.stdout).toBe("");
			}
			const result = await cli(empty);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("LOCAL REHEARSAL");
			expect(JSON.parse(result.stdout)).toMatchObject({
				kind: "local-rehearsal",
				publishedRelease: false,
				exitCode: 2,
				failures: [
					{ reason: process.platform === "linux" ? "SOURCE_UNREADABLE" : "HOST_UNSUPPORTED" },
				],
			});
		}, 20_000);

		// The suite also runs in a source copy without .git. Give the rehearsal its own HEAD.
		const checkout = async () => {
			const path = directory();
			const copy = (name: string) => {
				cpSync(join(root, name), join(path, name));
				return read(name);
			};
			copy("package.json");
			copy("sdks/go/go.mod");
			readSdkSources(copy);
			const env = {
				PATH: process.env.PATH ?? "",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			};
			const git = async (...args: string[]) => {
				const result = await runChild("git", args, {
					cwd: path,
					env,
					timeoutMs: 10_000,
					maxOutputBytes: 1024,
				});
				expect(result.status).toBe(0);
				return result.stdout.trim();
			};
			await git("init", "--quiet");
			await git("add", "--all");
			await git(
				"-c",
				"user.name=Rehearsal",
				"-c",
				"user.email=rehearsal@example.invalid",
				"commit",
				"-qm",
				"Fixture",
			);
			return { root: path, env, commit: await git("rev-parse", "HEAD") };
		};
		/** Five files as a release build leaves them, with a small crate in place of the real one. */
		const built = async (commit: string) => {
			const base = directory();
			const { wheel, sdist, crate, manifest, sums } = assetNames(VERSION);
			const source = join(directory(), `rolebook-${VERSION}`);
			mkdirSync(source);
			writeFileSync(join(source, "Cargo.toml"), '[package]\nname = "rolebook"\n');
			const packed = await runChild(
				"tar",
				["-czf", join(base, crate), "-C", join(source, ".."), `rolebook-${VERSION}`],
				{ env: { PATH: process.env.PATH ?? "" }, timeoutMs: 10_000, maxOutputBytes: 1024 },
			);
			expect(packed.status).toBe(0);
			for (const name of [wheel, sdist, sums]) writeFileSync(join(base, name), `local ${name}`);
			writeFileSync(join(base, manifest), JSON.stringify({ version: VERSION, commit }));
			return base;
		};
		const wheelSha256 = createHash("sha256")
			.update(`local ${assetNames(VERSION).wheel}`)
			.digest("hex");

		test("runs the same containers on a local fixture and never calls it a release", async () => {
			const { commit, ...source } = await checkout();
			const { host, stages, urls, scratch } = rehearsal({
				other: runChild,
				host: source,
				wheelSha256,
			});
			const report = await rehearse(await built(commit), host);
			expect(report.failures).toEqual([]);
			expect(report).toMatchObject({
				kind: "local-rehearsal",
				publishedRelease: false,
				exitCode: 0,
			});
			expect(report).not.toContainAnyKeys(["schemaVersion", "ecosystem", "results"]);
			// The workflow accepts only a complete report, so a changed phase or field must fail here.
			const assets = report.sdk?.assets ?? {};
			const expected = { mode: "sdk-rehearsal", commit, version: VERSION, assets } as const;
			expect(readReport(JSON.stringify(report), 0, expected)).toBeDefined();
			expect(urls).toEqual([]);
			expect(stages).toHaveLength(9);
			for (const { client, script, source } of stages)
				expect(source("/fixture") !== "").toBe(script === "acquire" && client !== "python");
			expect(named(stages, "go", "acquire").request.commands[1]?.env).toMatchObject({
				GOPROXY: "direct",
				GOSUMDB: "off",
				GIT_CONFIG_GLOBAL: "/inputs/gitconfig",
			});
			expect(readdirSync(scratch)).toEqual([]);
		}, 20_000);

		test("refuses artifacts of another commit", async () => {
			const { host, stages } = rehearsal({ other: runChild, host: await checkout() });
			expect(await rehearse(await built("b".repeat(40)), host)).toMatchObject({
				exitCode: 1,
				failures: [{ reason: "SDK_ASSET_MISMATCH", subject: "release.json" }],
			});
			expect(stages).toEqual([]);
		}, 20_000);

		test("puts the Go module and the packaged crate on one commit with all four tags", async () => {
			const source = await checkout();
			const assets = await built(source.commit);
			const fixture = await createFixture(
				{
					execute: runChild,
					network: network(() => undefined).value,
					scratch: directory(),
				},
				source.root,
				VERSION,
				join(assets, assetNames(VERSION).crate),
			);
			const git = async (...args: string[]) =>
				(
					await runChild("git", [`--git-dir=${fixture.repository}`, ...args], {
						env: { PATH: process.env.PATH ?? "" },
						timeoutMs: 10_000,
						maxOutputBytes: 1024 * 1024,
					})
				).stdout.trim();
			const files = (await git("ls-tree", "-r", "--name-only", "HEAD")).split("\n");
			expect(files).toContain("sdks/go/go.mod");
			expect(files).toContain("sdks/rust/Cargo.toml");
			expect(files.every((file) => /^sdks\/(go|rust)\//.test(file))).toBe(true);
			for (const tag of releaseTags(VERSION))
				expect(await git("rev-parse", `refs/tags/${tag}`)).toBe(fixture.commit);
		}, 20_000);

		test("cannot be reached from the published check", () => {
			const published = join(root, "scripts/release");
			const sources = (readdirSync(published, { recursive: true }) as string[]).filter((path) =>
				/\.(ts|mjs)$/.test(path),
			);
			expect(sources).toContain("published/sdks.ts");
			for (const path of sources) {
				const text = readFileSync(join(published, path), "utf8");
				expect(text).not.toMatch(/from "[^"]*tests\//);
				expect(text).not.toMatch(/GOSUMDB: "off"|insteadOf/);
			}
			const { go, files, mounts: extra } = rehearsalOrigins({ repository: "/r", commit: COMMIT });
			expect([go.settings.GOSUMDB, extra.length, Object.keys(files)]).toEqual([
				"off",
				1,
				["gitconfig"],
			]);
		});
	});
});
