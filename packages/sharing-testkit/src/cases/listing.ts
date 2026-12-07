import type { SharingAdapterContractSubject } from "../fixtures.js";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	ids,
	malformedCursors,
	owner,
	rejectsWithInvalidCursor,
	tenant,
	tenantA,
	truthy,
	viewer,
} from "../support.js";

/* Accessible-resource pagination and malformed-cursor rejection. */

const seededIds = ["project_a", "project_b", "project_c", "project_private"] as const;

/**
 * `listAccessible()` seals the adapter's position, which is usually the last scanned resource ID,
 * so a returned cursor never contains a resource ID, whether or not the actor may read it.
 */
function concealsResourceIds(cursor: string, message: string): void {
	for (const id of seededIds) {
		truthy(!cursor.includes(id), `${message} must not contain the resource ID ${id}`);
	}
}

export const paginatesAccessibleResources: ContractCaseDefinition = {
	name: "returns complete, deduplicated, cursor-paginated accessible resources",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed("project_a", [{ subject: viewer, role: "viewer" }]);
		await test.seed("project_b", [{ subject: viewer, role: "viewer" }]);
		await test.seed("project_c", [{ subject: viewer, role: "viewer" }]);
		await test.seed("project_private");
		const viewerTenant = tenant(test.sharing, viewer);
		const first = await viewerTenant.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
		});
		truthy(first.nextCursor, "first page must return a cursor");
		concealsResourceIds(first.nextCursor, "the first page's cursor");
		const second = await viewerTenant.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
			cursor: first.nextCursor,
		});
		truthy(second.nextCursor, "second page must return a cursor");
		concealsResourceIds(second.nextCursor, "the second page's cursor");
		const third = await viewerTenant.listAccessible({
			type: "project",
			action: "read",
			limit: 1,
			cursor: second.nextCursor,
		});
		equal(third.exhausted, true, "final page must be exhausted");
		const listed = [...ids([...first.resources, ...second.resources, ...third.resources])].sort();
		equal(
			listed.join(","),
			"project_a,project_b,project_c",
			"pages must contain each allowed resource exactly once and omit private resources",
		);
	},
};

export const rejectsMalformedListingCursors: ContractCaseDefinition = {
	name: "rejects malformed listing cursors with a stable INVALID_CURSOR range error",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		// A position the adapter itself issued is still not a listing cursor: core accepts only the
		// sealed cursors it returns, and never forwards anything else to the adapter.
		const position = (
			await test.adapter.listCandidates({
				tenantId: tenantA,
				principals: [owner],
				includeAllTenantResources: false,
				resourceIds: [],
				limit: 1,
			})
		).candidates[0]?.cursor;
		truthy(position, "the adapter must list the owner's seeded resource");
		await rejectsWithInvalidCursor(
			() =>
				tenant(test.sharing, owner).listAccessible({
					type: "project",
					action: "read",
					limit: 1,
					cursor: position,
				}),
			"accessible-resource listing must reject a raw adapter position",
		);
		for (const cursor of malformedCursors) {
			const label = typeof cursor === "string" ? `${cursor.length}-character` : typeof cursor;
			await rejectsWithInvalidCursor(
				() =>
					test.adapter.listCandidates({
						tenantId: tenantA,
						principals: [owner],
						includeAllTenantResources: false,
						resourceIds: [],
						cursor: cursor as never,
						limit: 1,
					}),
				`adapter candidate listing must reject a malformed ${label} cursor`,
			);
			await rejectsWithInvalidCursor(
				() =>
					tenant(test.sharing, owner).listAccessible({
						type: "project",
						action: "read",
						limit: 1,
						cursor: cursor as never,
					}),
				`accessible-resource listing must reject a malformed ${label} cursor`,
			);
		}
	},
};

export const listsExactlyWhatRolebookAllows: ContractCaseDefinition = {
	name: "lists exactly what authorize() allows across roles, expiry, ownership, and invitations",
	async run(factory) {
		const test = await fixture(factory);
		const start = test.now().getTime();
		await test.seed("project_a", [{ subject: viewer, role: "viewer" }]);
		await test.seed("project_b", [{ subject: viewer, role: "editor" }]);
		// Live for the whole case, an hour past both the fixture clock and real time: a strict SQL
		// page judges expiry by the database clock (real time) while authorize() reads the fixture
		// clock, so no comparison below may straddle an expiry. The expiry transition is proven
		// separately on project_e.
		const expiringAt = Math.max(start, Date.now()) + 3_600_000;
		await test.seed("project_c", [
			{ subject: viewer, role: "viewer", expiresAt: new Date(expiringAt) },
		]);
		await test.seed("project_d");
		const issued = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: { type: "project", id: "project_d" },
			recipient: { type: "subject", subject: viewer },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "listing-invite-d",
		});
		truthy(issued.ok, "the invitation must be issued");

		async function listAll(
			actor: SharingAdapterContractSubject,
			action: string,
			limit: number,
		): Promise<readonly string[]> {
			const found: string[] = [];
			let cursor: string | undefined;
			for (let calls = 0; calls < 50; calls += 1) {
				const page = await tenant(test.sharing, actor).listAccessible({
					type: "project",
					action,
					limit,
					...(cursor === undefined ? {} : { cursor }),
				});
				truthy(page.resources.length <= limit, "a listing page must respect its limit");
				if (!page.exhausted) truthy(page.nextCursor, "a non-exhausted page must continue");
				found.push(...page.resources.map((entry) => entry.resource.id));
				if (page.exhausted) return found;
				cursor = page.nextCursor;
			}
			throw new Error("listing did not exhaust");
		}

		async function allowed(
			actor: SharingAdapterContractSubject,
			action: string,
		): Promise<readonly string[]> {
			const resources = ["project_a", "project_b", "project_c", "project_d"] as const;
			const found: string[] = [];
			for (const id of resources) {
				if (
					(
						await tenant(test.sharing, actor).authorize({
							resource: { type: "project", id },
							action,
						})
					).allowed
				)
					found.push(id);
			}
			return found;
		}

		for (const actor of [owner, viewer, editor]) {
			for (const action of ["read", "manage_members"]) {
				for (const limit of [1, 100]) {
					equal(
						(await listAll(actor, action, limit)).join(","),
						(await allowed(actor, action)).join(","),
						`${actor.id} ${action} limit ${limit}`,
					);
				}
			}
		}
		equal(
			(await listAll(owner, "read", 100)).join(","),
			"project_a,project_b,project_c,project_d",
			"owner read lists every seeded project",
		);
		equal(
			(await listAll(viewer, "read", 100)).join(","),
			"project_a,project_b,project_c",
			"viewer read lists memberships and not the invitation",
		);
		equal(
			(await listAll(viewer, "manage_members", 100)).join(","),
			"",
			"viewer manage_members lists nothing",
		);
		// The expiry transition, isolated: a membership a little ahead of both clocks, then both clocks
		// past it (the fixture clock set, real time waited out), then one comparison each.
		const soon = Math.max(test.now().getTime(), Date.now()) + 1_000;
		await test.seed("project_e", [{ subject: viewer, role: "viewer", expiresAt: new Date(soon) }]);
		// Live before the transition, so the dead assertions below cannot pass vacuously.
		equal(
			(
				await tenant(test.sharing, viewer).authorize({
					resource: { type: "project", id: "project_e" },
					action: "read",
				})
			).allowed,
			true,
			"authorize allows through the membership before it expires",
		);
		test.setNow(new Date(soon + 1_000));
		const remaining = soon - Date.now();
		if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining + 50));
		equal(
			(await listAll(viewer, "read", 100)).join(","),
			"project_a,project_b,project_c",
			"viewer read drops the expired membership and keeps the live expiring one",
		);
		equal(
			(await allowed(viewer, "read")).join(","),
			"project_a,project_b,project_c",
			"authorize drops the expired membership and keeps the live expiring one",
		);
		equal(
			(
				await tenant(test.sharing, viewer).authorize({
					resource: { type: "project", id: "project_e" },
					action: "read",
				})
			).allowed,
			false,
			"authorize denies through the expired membership",
		);
	},
};
