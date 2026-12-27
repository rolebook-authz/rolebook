import "./setup-dom.js";
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import * as mutations from "../src/core/mutations.js";
import { type SharingResource, scopeKey } from "../src/core/scope.js";
import { SharingProvider, useSharingMutations } from "../src/index.js";
import { createUnresolvedStore } from "../src/react/unresolved.js";
import {
	type Deferred,
	deferred,
	project,
	scope,
	scriptedClient,
	withoutGlobal,
} from "./helpers.js";

const second = { type: "project", id: "project_2" };
const key = scopeKey(scope, project);

let added: Mock<typeof window.addEventListener>;
let removed: Mock<typeof window.removeEventListener>;

beforeEach(() => {
	added = spyOn(window, "addEventListener");
	removed = spyOn(window, "removeEventListener");
});

afterEach(() => {
	added.mockRestore();
	removed.mockRestore();
});

/** The `storage` listeners a spy was called with, in order. */
const storageListeners = (spy: typeof added | typeof removed) =>
	spy.mock.calls.flatMap(([type, listener]) =>
		type === "storage" ? [listener as (event: Event) => void] : [],
	);

/**
 * Deliver one `storage` event as a browser does. A browser empties the microtask queue after each
 * listener it calls; `dispatchEvent` from a script does not, because the script is still running.
 */
async function deliver(): Promise<void> {
	const event = new Event("storage");
	for (const listener of storageListeners(added)) {
		listener(event);
		await Promise.resolve();
	}
}

describe("panels of one provider share one storage listener", () => {
	function Panel({ resource }: { readonly resource: SharingResource }) {
		return <output>{useSharingMutations(resource).unresolved.length}</output>;
	}

	test("one event lists each watched resource once; the last unmount removes the listener", async () => {
		const create = mutations.createSharingMutationRunner;
		const listed: SharingResource[] = [];
		const listings: Promise<unknown>[] = [];
		const created = spyOn(mutations, "createSharingMutationRunner").mockImplementation(
			(options) => {
				const runner = create(options);
				return {
					...runner,
					unresolved: (at, resource) => {
						listed.push(resource);
						const listing = runner.unresolved(at, resource);
						listings.push(listing);
						return listing;
					},
				};
			},
		);
		const root = createRoot(document.createElement("div"));
		try {
			await act(async () => {
				root.render(
					<SharingProvider
						client={scriptedClient()}
						scope={scope}
						intentStore={createMemoryIntentStore()}
					>
						<Panel resource={project} />
						<Panel resource={project} />
						<Panel resource={project} />
						<Panel resource={second} />
					</SharingProvider>,
				);
			});
			await act(async () => {
				await Promise.all(listings);
			});
			expect(listed).toEqual([project, second]);
			expect(storageListeners(added)).toHaveLength(1);

			listed.length = 0;
			await act(async () => {
				await deliver();
				await Promise.all(listings);
			});
			expect(listed).toEqual([project, second]);
			expect(storageListeners(removed)).toHaveLength(0);
		} finally {
			await act(async () => root.unmount());
			created.mockRestore();
		}
		expect(storageListeners(added)).toHaveLength(1);
		expect(storageListeners(removed)).toEqual(storageListeners(added));
	});
});

describe("watchStorage", () => {
	/** A store whose listings the test answers, with one subscriber per resource. */
	function watched() {
		const listed: SharingResource[] = [];
		const listings: Deferred<readonly mutations.UnresolvedIntent[]>[] = [];
		const store = createUnresolvedStore({
			unresolved: (_scope: unknown, resource: SharingResource) => {
				listed.push(resource);
				const listing = deferred<readonly mutations.UnresolvedIntent[]>();
				listings.push(listing);
				return listing.promise;
			},
		} as unknown as mutations.SharingMutationRunner);
		store.subscribe(key, () => {});
		store.subscribe(scopeKey(scope, second), () => {});
		return { store, listed, listings };
	}

	test("a resource is refreshed until its last watcher stops, and stopping twice counts once", async () => {
		const { store, listed } = watched();
		const stopFirst = store.watchStorage(scope, project);
		const stopAgain = store.watchStorage({ ...scope }, { ...project });
		const stopSecond = store.watchStorage(scope, second);
		expect(storageListeners(added)).toHaveLength(1);

		stopFirst();
		stopFirst();
		await deliver();
		expect(listed).toEqual([project, second]);

		stopAgain();
		await deliver();
		expect(listed).toEqual([project, second, second]);
		expect(storageListeners(removed)).toHaveLength(0);

		stopSecond();
		stopSecond();
		expect(storageListeners(removed)).toEqual(storageListeners(added));

		// Watching again listens again.
		const stop = store.watchStorage(scope, project);
		expect(storageListeners(added)).toHaveLength(2);
		stop();
		expect(storageListeners(removed)).toHaveLength(2);
	});

	test("an event overtakes a listing that hangs", async () => {
		const { store, listings } = watched();
		const stop = store.watchStorage(scope, project);
		await deliver();
		await deliver();
		expect(listings).toHaveLength(2);
		const answer = (intentId: string) =>
			[{ intentId }] as unknown as readonly mutations.UnresolvedIntent[];
		listings[1]?.resolve(answer("new"));
		await Promise.resolve();
		listings[0]?.resolve(answer("old"));
		await Promise.resolve();
		expect(store.get(key).unresolved).toEqual(answer("new"));
		stop();
	});

	test("without a window nothing is registered", async () => {
		const { store } = watched();
		await withoutGlobal("window", async () => store.watchStorage(scope, project)());
		expect(storageListeners(added)).toHaveLength(0);
		expect(storageListeners(removed)).toHaveLength(0);
	});
});
