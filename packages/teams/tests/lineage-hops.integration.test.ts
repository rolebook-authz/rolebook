/**
 * Frozen a71 four-hop and five-hop cases on the public SQLite adapter and the default
 * worker (`createBunSqliteQueryExecutor`).
 *
 * The acceptance manifest delegates these two cases here. This file calls the team
 * directory, the authorized graph facade, and Core. A Core check of the fixture's stated
 * principals is not this proof.
 */
import { afterAll, expect, test } from "bun:test";
import { capabilityStatus } from "../../sharing-testkit/prototypes/relationship-acceptance/capabilities.js";
import {
	type FrozenLineageHopCase,
	type FrozenRef,
	frozenLineageHopCases,
} from "../../sharing-testkit/prototypes/relationship-acceptance/lineage-hop-cases.js";
import { LINEAGE_HOP_TENANT, proveFrozenLineageHops } from "./lineage-hop-proof.js";
import { closeLineageLabs, openLineageLab } from "./lineage-lab.js";

const hops = frozenLineageHopCases();
const { four, five } = hops;

afterAll(() => {
	closeLineageLabs();
});

function chain(entry: FrozenLineageHopCase): FrozenRef[] {
	const first = entry.lineage.parents[0];
	if (!first) throw new Error(`${entry.id} has no links`);
	return [first.child, ...entry.lineage.parents.map((link) => link.parent)];
}

test("four parent links reach the subject and the fifth link and read do not truncate", async () => {
	expect(capabilityStatus("sharing.group-lineage/1")).toBe("delegated");
	const teamIds = [...new Set(chain(five).map((group) => group.id))];
	const lab = await openLineageLab({
		label: "a71-hops",
		tenants: [LINEAGE_HOP_TENANT],
		teams: teamIds.map((id) => ({ tenantId: LINEAGE_HOP_TENANT, id })),
		members: four.lineage.direct.map((group) => ({
			tenantId: LINEAGE_HOP_TENANT,
			teamId: group.id,
			userId: four.subject.id,
		})),
		documents: [{ tenantId: LINEAGE_HOP_TENANT, id: four.resource.id }],
		ancestors: four.ancestors.map((ancestor) => ({ type: ancestor.type, id: ancestor.id })),
	});
	try {
		await proveFrozenLineageHops(lab);
	} finally {
		await lab.close();
	}
});
