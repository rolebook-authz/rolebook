import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	type AccessiblePage,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	InvalidCursorError,
	type MemorySharingAdapter,
	type SharingAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import { staticPageIdentity, withPageReads } from "./page-hooks.js";

// A principal with a conditional, tenant-wide allow pages through a tenant it can mostly not read.
// Every scanned position is a resource ID, and most of them are resources it was denied.

const alice = Object.freeze({ type: "user", id: "alice" });
const bob = Object.freeze({ type: "user", id: "bob" });
const owner = Object.freeze({ type: "user", id: "owner" });
const isPublic = Object.freeze({
	fact: "resource.public",
	operator: "equals",
	value: true,
} as const);

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "update", "manage"] },
		folder: { parent: "workspace", actions: ["browse", "manage"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:*" }] },
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:browse" }] },
		public_reader: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "project:read", where: isPublic },
				{ effect: "allow", permission: "project:update", where: isPublic },
				{ effect: "allow", permission: "folder:browse" },
			],
		},
	},
});

function id(index: number): string {
	return `res-${String(index).padStart(5, "0")}`;
}

function seed(
	adapter: MemorySharingAdapter,
	tenantId: string,
	type: "project" | "folder",
	count: number,
	publicIndices: ReadonlySet<number> | "all",
): void {
	for (let index = 0; index < count; index += 1) {
		const resourceId = id(index);
		adapter.seed({
			tenantId,
			resourceId,
			resource: trustedResource({ type, id: resourceId }, [{ type: "workspace", id: tenantId }], {
				public: publicIndices === "all" || publicIndices.has(index),
			}),
			owner,
		});
	}
}

/** Shared storage and call counters for every sharing instance a test builds over it. */
function storage() {
	const projects = createMemorySharingAdapter();
	const folders = createMemorySharingAdapter();
	const calls = { identity: 0, candidates: 0, positions: [] as Array<string | undefined> };
	const ineligible = new Set<string>();
	// Listing reads through the page session; count the session's candidate reads.
	const counted = (adapter: SharingAdapter): SharingAdapter =>
		withPageReads(adapter, {
			async listCandidates(input, read) {
				calls.candidates += 1;
				calls.positions.push(input.cursor);
				return read(input);
			},
		});
	const projectAdapter = counted(projects);
	const folderAdapter = counted(folders);
	const definition = defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				// `view` maps to the same permission as `read`; a cursor is still bound to its label.
				actions: { read: "project:read", view: "project:read", update: "project:update" },
				management: {
					members: "project:manage",
					invitations: "project:manage",
					ownership: "project:manage",
				},
				adapter: projectAdapter,
			},
			folder: {
				memberRoles: { viewer: "folder_viewer" },
				ownershipRole: "folder_owner",
				actions: { browse: "folder:browse" },
				management: {
					members: "folder:manage",
					invitations: "folder:manage",
					ownership: "folder:manage",
				},
				adapter: folderAdapter,
			},
		},
	});
	const invitationTokens = createHmacInvitationTokens(generateInvitationTokenKey());
	function sharing(listingCursorKey?: string | Uint8Array | readonly (string | Uint8Array)[]) {
		return createSharing({
			definition,
			identity: staticPageIdentity({
				async resolvePrincipal(input): Promise<TenantPrincipal> {
					calls.identity += 1;
					const subject = Object.freeze({ type: input.subject.type, id: input.subject.id });
					const tenantScope = Object.freeze({ type: "workspace", id: input.tenantId });
					return Object.freeze({
						eligible: !ineligible.has(subject.id),
						subject,
						tenantScope,
						assignments: Object.freeze([
							Object.freeze({
								subject,
								role: "public_reader",
								scope: Object.freeze({ resource: tenantScope, appliesTo: "descendants" as const }),
							}),
						]),
					});
				},
				async matchesInvitationRecipient() {
					return false;
				},
			}),
			invitationTokens,
			...(listingCursorKey === undefined ? {} : { listingCursorKey }),
		});
	}
	return { projects, folders, calls, ineligible, sharing };
}

/** The cursor neither contains nor decodes to any resource ID, in any common encoding. */
function expectSealed(cursor: string): void {
	expect(cursor).toMatch(/^[A-Za-z0-9_-]{398}$/);
	expect(cursor).not.toContain("res-");
	const bytes = Buffer.from(cursor, "base64url");
	for (const encoding of ["utf8", "utf16le", "latin1"] as const) {
		expect(bytes.includes(Buffer.from("res-", encoding))).toBe(false);
	}
	expect(Buffer.from(cursor, "base64").toString("latin1")).not.toContain("res-");
}

async function rejectsInvalidCursor(listing: Promise<unknown>): Promise<void> {
	await expect(listing).rejects.toBeInstanceOf(InvalidCursorError);
	await expect(listing).rejects.toMatchObject({
		name: "InvalidCursorError",
		code: "INVALID_CURSOR",
	});
}

describe("sealed listing cursors", () => {
	for (const [name, key] of [
		["the default per-instance key", undefined],
		["a configured key", generateListingCursorKey()],
	] as const) {
		test(`never return a scanned resource ID on an empty, partial, or full page, with ${name}`, async () => {
			const { projects, sharing } = storage();
			// 5,000 resources, three of them public: a 2,000-candidate scan first finds nothing, then
			// fills a page of two, then finds one before the bound stops it.
			seed(projects, "t1", "project", 5_000, new Set([2_500, 2_501, 3_000]));
			const tenant = sharing(key).forTenant({ tenantId: "t1", actor: alice });
			const pages: AccessiblePage[] = [];
			let cursor: string | undefined;
			do {
				const page = await tenant.listAccessible({
					type: "project",
					action: "read",
					limit: 2,
					...(cursor === undefined ? {} : { cursor }),
				});
				pages.push(page);
				cursor = page.nextCursor;
				expect(page.exhausted).toBe(cursor === undefined);
				if (cursor !== undefined) expectSealed(cursor);
			} while (cursor !== undefined && pages.length < 10);

			expect(pages.map((page) => [page.resources.length, page.exhausted])).toEqual([
				[0, false],
				[2, false],
				[1, false],
				[0, true],
			]);
			expect(pages.flatMap((page) => page.resources.map(({ resource }) => resource.id))).toEqual([
				id(2_500),
				id(2_501),
				id(3_000),
			]);
		}, 30_000);
	}

	test("page through every allowed resource exactly once with either key", async () => {
		for (const key of [undefined, generateListingCursorKey()]) {
			const { projects, sharing } = storage();
			seed(projects, "t1", "project", 60, "all");
			const tenant = sharing(key).forTenant({ tenantId: "t1", actor: alice });
			const listed: string[] = [];
			let cursor: string | undefined;
			for (let pages = 0; pages < 20; pages += 1) {
				const page = await tenant.listAccessible({
					type: "project",
					action: "read",
					limit: 7,
					...(cursor === undefined ? {} : { cursor }),
				});
				listed.push(...page.resources.map(({ resource }) => resource.id));
				if (page.exhausted) break;
				cursor = page.nextCursor;
			}
			expect(listed).toEqual(Array.from({ length: 60 }, (_, index) => id(index)));
		}
	});

	test("are bound to the tenant, actor, resource type, and action they were issued for", async () => {
		const { projects, folders, calls, sharing } = storage();
		for (const tenantId of ["t1", "t2"]) {
			seed(projects, tenantId, "project", 3, "all");
			seed(folders, tenantId, "folder", 3, "all");
		}
		const instance = sharing();
		const asAlice = instance.forTenant({ tenantId: "t1", actor: alice });
		const { nextCursor: cursor } = await asAlice.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
		});
		if (cursor === undefined) throw new Error("Expected a continuation cursor");
		const before = { ...calls };

		await rejectsInvalidCursor(
			instance
				.forTenant({ tenantId: "t1", actor: bob })
				.listAccessible({ type: "project", action: "read", limit: 1, cursor }),
		);
		await rejectsInvalidCursor(
			instance
				.forTenant({ tenantId: "t2", actor: alice })
				.listAccessible({ type: "project", action: "read", limit: 1, cursor }),
		);
		await rejectsInvalidCursor(
			asAlice.listAccessible({ type: "folder", action: "browse", limit: 1, cursor }),
		);
		await rejectsInvalidCursor(
			asAlice.listAccessible({ type: "project", action: "update", limit: 1, cursor }),
		);
		await rejectsInvalidCursor(
			asAlice.listAccessible({ type: "project", action: "view", limit: 1, cursor }),
		);
		// A foreign cursor fails closed before the identity or storage adapter sees it.
		expect(calls.identity).toBe(before.identity);
		expect(calls.candidates).toBe(before.candidates);

		const next = await asAlice.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
			cursor,
		});
		expect(next.resources.map(({ resource }) => resource.id)).toEqual([id(1)]);
		expect(calls.positions.at(-1)).toBe(id(0));
	});

	test("reject tampered, truncated, oversized, malformed, and foreign-key cursors as INVALID_CURSOR", async () => {
		const { projects, calls, sharing } = storage();
		seed(projects, "t1", "project", 3, "all");
		const instance = sharing();
		const tenant = instance.forTenant({ tenantId: "t1", actor: alice });
		const list = (cursor: unknown) =>
			tenant.listAccessible({
				type: "project",
				action: "read",
				limit: 1,
				cursor: cursor as string,
			});
		const { nextCursor: cursor } = await tenant.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
		});
		if (cursor === undefined) throw new Error("Expected a continuation cursor");
		const before = { ...calls };

		for (let index = 0; index < cursor.length; index += 1) {
			const replacement = cursor[index] === "A" ? "B" : "A";
			await rejectsInvalidCursor(
				list(`${cursor.slice(0, index)}${replacement}${cursor.slice(index + 1)}`),
			);
		}
		expect(calls.identity).toBe(before.identity);
		expect(calls.candidates).toBe(before.candidates);
		const otherVersion = Buffer.from(cursor, "base64url");
		otherVersion[0] = 2;
		const { nextCursor: otherKeyCursor } = await sharing()
			.forTenant({ tenantId: "t1", actor: alice })
			.listAccessible({ type: "project", action: "read", limit: 1 });
		const configuredKeyCursor = (
			await sharing(generateListingCursorKey())
				.forTenant({ tenantId: "t1", actor: alice })
				.listAccessible({ type: "project", action: "read", limit: 1 })
		).nextCursor;
		const counted = { ...calls };
		for (const invalid of [
			cursor.slice(0, -1),
			cursor.slice(1),
			cursor.slice(0, 200),
			`${cursor}A`,
			`${cursor}AAAA`,
			`${cursor}=`,
			cursor.replace(/[A-Za-z]/, "+"),
			cursor.replace(/[A-Za-z]/, "/"),
			"A".repeat(513),
			"A".repeat(100_000),
			otherVersion.toString("base64url"),
			otherKeyCursor,
			configuredKeyCursor,
			id(0),
			"",
			null,
			42,
			{ toString: () => cursor },
		]) {
			await rejectsInvalidCursor(list(invalid));
		}
		expect(calls.identity).toBe(counted.identity);
		expect(calls.candidates).toBe(counted.candidates);

		const continued = await list(cursor);
		expect(continued.resources.map(({ resource }) => resource.id)).toEqual([id(1)]);
	});

	test("continue across instances sharing a configured key and rotate through an ordered key list", async () => {
		const { projects, sharing } = storage();
		seed(projects, "t1", "project", 6, "all");
		const oldKey = generateListingCursorKey();
		const newKey = generateListingCursorKey();
		const page = (
			instance: ReturnType<typeof sharing>,
			cursor?: string,
		): Promise<AccessiblePage<"project">> =>
			instance.forTenant({ tenantId: "t1", actor: alice }).listAccessible({
				type: "project",
				action: "read",
				limit: 1,
				...(cursor === undefined ? {} : { cursor }),
			});
		const ids = (result: AccessiblePage) => result.resources.map(({ resource }) => resource.id);

		const first = await page(sharing(oldKey));
		// A restart, or another process configured with the same key, continues the listing.
		const second = await page(sharing(oldKey), first.nextCursor);
		expect(ids(second)).toEqual([id(1)]);
		// An instance using its default key, or any other key, cannot open it.
		await rejectsInvalidCursor(page(sharing(), first.nextCursor));
		await rejectsInvalidCursor(page(sharing(newKey), first.nextCursor));

		// Rotation: the first key seals, every listed key opens.
		const rotated = sharing([newKey, oldKey]);
		const third = await page(rotated, second.nextCursor);
		expect(ids(third)).toEqual([id(2)]);
		await rejectsInvalidCursor(page(sharing(oldKey), third.nextCursor));
		expect(ids(await page(sharing(newKey), third.nextCursor))).toEqual([id(3)]);
		// Once the old key is dropped, its cursors are rejected.
		await rejectsInvalidCursor(page(sharing([newKey]), second.nextCursor));
	});

	test("have one fixed length and return any opaque adapter position exactly", async () => {
		const positions = ["a", "x".repeat(128), "\uD800", "é漢😀", "0"];
		const received: Array<string | undefined> = [];
		const base = createMemorySharingAdapter();
		const instance = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: withPageReads(
							{
								...base,
							},
							{
								async listCandidates(input) {
									received.push(input.cursor);
									const next = input.cursor === undefined ? 0 : positions.indexOf(input.cursor) + 1;
									return next < positions.length
										? { candidates: [], nextCursor: positions[next] as string, exhausted: false }
										: { candidates: [], exhausted: true };
								},
							},
						),
					},
				},
			}),
			identity: staticPageIdentity({
				async resolvePrincipal(input) {
					return Object.freeze({
						eligible: true,
						subject: input.subject,
						tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
						assignments: Object.freeze([]),
					});
				},
				async matchesInvitationRecipient() {
					return false;
				},
			}),
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		const tenant = instance.forTenant({ tenantId: "t1", actor: alice });
		const cursors: string[] = [];
		let cursor: string | undefined;
		for (;;) {
			const page = await tenant.listAccessible({
				type: "project",
				action: "read",
				limit: 1,
				...(cursor === undefined ? {} : { cursor }),
			});
			if (page.exhausted) break;
			cursor = page.nextCursor as string;
			cursors.push(cursor);
		}
		expect(received).toEqual([undefined, ...positions]);
		expect(new Set(cursors.map((sealed) => sealed.length))).toEqual(new Set([398]));
		// Sealing the same position twice yields unrelated cursors.
		const again = await tenant.listAccessible({ type: "project", action: "read", limit: 1 });
		expect(again.nextCursor).not.toBe(cursors[0]);
	});

	test("let a cursor holder who lost eligibility receive only an empty exhausted page", async () => {
		const { projects, ineligible, sharing } = storage();
		seed(projects, "t1", "project", 3, "all");
		const tenant = sharing().forTenant({ tenantId: "t1", actor: alice });
		const { nextCursor: cursor } = await tenant.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
		});
		if (cursor === undefined) throw new Error("Expected a continuation cursor");
		ineligible.add(alice.id);
		await expect(
			tenant.listAccessible({ type: "project", action: "read", limit: 1, cursor }),
		).resolves.toEqual({ resources: [], exhausted: true });
	});
});

describe("listing cursor keys", () => {
	const { sharing } = storage();

	test("reject unsupported, short, and non-random keys", () => {
		for (const key of [new ArrayBuffer(32), 64, null, { length: 32 }, new Uint16Array(32)]) {
			expect(() => sharing(key as never)).toThrow(
				"Listing cursor keys must be a string or Uint8Array",
			);
		}
		for (const key of [new Uint8Array(31), distinctBytes(31)]) {
			expect(() => sharing(key)).toThrow("Listing cursor keys must contain at least 32 bytes");
		}
		for (const key of [
			"too-short-for-a-listing-key",
			"A-Listing-Cursor-Passphrase-Of-Any-Length-At-All",
			"a".repeat(32),
			Buffer.from(distinctBytes(32)).toString("base64url"),
		]) {
			expect(() => sharing(key)).toThrow(
				"Listing cursor keys given as a string must come from generateListingCursorKey(); pass other random key material as a Uint8Array of at least 32 bytes, or an existing string key as new TextEncoder().encode(key)",
			);
		}
		for (const key of [
			new Uint8Array(64),
			Uint8Array.from({ length: 64 }, (_, index) => index % 7),
		]) {
			expect(() => sharing(key)).toThrow(
				"Listing cursor keys must be random; use generateListingCursorKey() to create one",
			);
		}
		for (const keys of [[], Array.from({ length: 9 }, () => generateListingCursorKey())]) {
			expect(() => sharing(keys)).toThrow(
				"listingCursorKey must be one key or a list of 1 to 8 keys",
			);
		}
		expect(() => sharing([generateListingCursorKey(), "a".repeat(32)])).toThrow(
			"Listing cursor keys given as a string must come from generateListingCursorKey()",
		);
	});

	test("generate distinct checked keys over 32 random bytes", () => {
		const key = generateListingCursorKey();
		expect(key).toMatch(/^rbk1_[A-Za-z0-9_-]{49}$/);
		expect(Buffer.from(key.slice(5, 48), "base64url").byteLength).toBe(32);
		expect(generateListingCursorKey()).not.toBe(key);
	});

	test("copy a caller-owned key and accept a secret shared with invitation tokens", async () => {
		const { projects, sharing: build } = storage();
		seed(projects, "t1", "project", 3, "all");
		const secret = Buffer.from(generateInvitationTokenKey());
		createHmacInvitationTokens(secret);
		const instance = build(secret);
		const tenant = instance.forTenant({ tenantId: "t1", actor: alice });
		const { nextCursor: cursor } = await tenant.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
		});
		if (cursor === undefined) throw new Error("Expected a continuation cursor");
		secret.fill(0);
		const next = await tenant.listAccessible({ type: "project", action: "read", limit: 1, cursor });
		expect(next.resources.map(({ resource }) => resource.id)).toEqual([id(1)]);
	});
});

function distinctBytes(bytes: number): Uint8Array {
	return Uint8Array.from({ length: bytes }, (_, index) => (index * 37 + 11) % 256);
}
