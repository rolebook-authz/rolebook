# Load a trusted resource

Attributes carry only facts the policy's conditions read. Omit a column rather than pass `undefined`. Ancestors are the immediate parent first, then each parent up to the root. A right-typed ancestor id is not proof: it must come from the loaded row.

```ts file=authz/resource.ts
import { trustedResource } from "@rolebook/core";

export async function loadTrustedProject(tenantId: string, id: string) {
	const row = await loadProjectRow({ tenantId, id });
	if (!row || row.workspace_id !== tenantId) return undefined;
	return trustedResource(
		{ type: "project", id: row.id },
		[{ type: "workspace", id: row.workspace_id }],
		{ ownerId: row.owner_id, status: row.status },
	);
}
```
