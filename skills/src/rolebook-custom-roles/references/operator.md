# Operator routes

Rolebook records the `actor` of every policy and custom-role change, but does not authorize it. Each route below first runs the app's operator check and answers 404 to anyone else. Tenant users never reach them.

```ts file=authz/operator.ts
// Stands for the app's own check that the request comes from one of the app's operators, not
// from a tenant user. Write the real one with the user; never copy this declaration.
export declare function requireOperator(
	request: Request,
): Promise<{ readonly operatorId: string } | undefined>;
```

## Publish a policy version

Publishing is three calls, and the operator sees the review before the last one:

1. `policies.saveDraft()` stores the policy under its digest (`SAVED`, or `EXISTS` for the same document). A policy the sharing definition cannot use answers `DEFINITION_INCOMPATIBLE`.
2. `policies.diff()` compares the draft with the active version. `policies.previewImpact()` evaluates sample subjects (at most 20, at most 50 resources each) under both versions and reports who gains and who loses each permission. `policies.previewCustomRoles()` lists the custom roles the draft would make unavailable. Show all three, and the generation they were read at.
3. `policies.publish()` activates the draft only if the generation is still the one reviewed. `GENERATION_CONFLICT` means another publish came first: review again. `ALREADY_ACTIVE` means it is active already.

## Custom roles

`customRoles.list()` returns the tenant's roles with their `status` (`available`, `retired`, `template_missing`, `exceeds_template`, `invalid`) and the `revision` to pass as `expectedRevision`. `customRoles.define()` creates or replaces one role; `customRoles.remove()` retires its name for good. `REVISION_CONFLICT` means another change came first: list again. A tenant holds at most 32 custom roles, each with at most 64 rules.

```ts file=authz/operator-routes.ts
import {
	CUSTOM_ROLE_LABEL,
	type CustomRoleLabel,
	PolicyUnavailableError,
} from "@rolebook/sharing";
import type { PolicyRule } from "@rolebook/core";
import { requireOperator } from "./operator";
import { policy } from "./policy";
import { sharing } from "./versioned-sharing-module";

const notFound = () => Response.json({ error: "Not found" }, { status: 404 });

async function asOperator(request: Request, work: (actor: { type: string; id: string }) => Promise<unknown>) {
	const operator = await requireOperator(request);
	if (!operator) return notFound();
	try {
		return Response.json(await work({ type: "operator", id: operator.operatorId }));
	} catch (error) {
		if (error instanceof PolicyUnavailableError) {
			return Response.json({ error: "Unavailable", reason: error.reason }, { status: 503 });
		}
		throw error;
	}
}

// Step 1: store the policy file's current content as a draft. It does not change access.
export function savePolicyDraft(request: Request) {
	return asOperator(request, (actor) => sharing.policies.saveDraft({ policy, actor }));
}

// Step 2: everything the operator reviews before publishing, with the generation it was read at.
export function reviewPolicyDraft(
	request: Request,
	input: { readonly digest: string; readonly tenantId: string; readonly sampleUserIds: readonly string[] },
) {
	return asOperator(request, async () => {
		const generation = (await sharing.refresh()).generation;
		const diff = await sharing.policies.diff({ from: "active", to: input.digest });
		const impact = await sharing.policies.previewImpact({
			candidate: input.digest,
			tenantId: input.tenantId,
			sample: {
				subjects: input.sampleUserIds.map((id) => ({ type: "user", id })),
				resourceType: "project",
				perSubjectLimit: 50,
			},
		});
		const customRoles = await sharing.policies.previewCustomRoles({
			candidate: input.digest,
			limit: 50,
		});
		return { generation, diff, impact, customRoles };
	});
}

// Step 3: publish exactly what was reviewed. A newer generation answers GENERATION_CONFLICT.
export function publishPolicyDraft(
	request: Request,
	input: { readonly digest: string; readonly reviewedGeneration: string },
) {
	return asOperator(request, (actor) =>
		sharing.policies.publish({
			digest: input.digest,
			expectedGeneration: input.reviewedGeneration,
			actor,
		}),
	);
}

export function listCustomRoles(request: Request, tenantId: string) {
	return asOperator(request, () => sharing.customRoles.list({ tenantId }));
}

export function defineCustomRole(
	request: Request,
	input: {
		readonly tenantId: string;
		readonly name: CustomRoleLabel;
		readonly template: "editor" | "viewer";
		readonly rules: readonly PolicyRule[];
		readonly expectedRevision: string;
	},
) {
	return asOperator(request, (actor) =>
		sharing.customRoles.define({ ...input, resourceType: "project", actor }),
	);
}

export function removeCustomRole(
	request: Request,
	input: { readonly tenantId: string; readonly name: CustomRoleLabel; readonly expectedRevision: string },
) {
	return asOperator(request, (actor) =>
		sharing.customRoles.remove({ ...input, resourceType: "project", actor }),
	);
}

// For the sharing routes of rolebook-add-sharing: a static role, or a custom label. Whether the
// tenant defined that label is decided by execute(), which answers ROLE_NOT_ALLOWED otherwise.
export function memberRole(value: unknown): "editor" | "viewer" | CustomRoleLabel | undefined {
	if (value === "editor" || value === "viewer") return value;
	return typeof value === "string" && CUSTOM_ROLE_LABEL.test(value)
		? (value as CustomRoleLabel)
		: undefined;
}
```

A custom role's rules may narrow the template, never widen it. With the policy above, `custom:draft_editor` on the `editor` template may update only drafts:

```json
{
	"name": "custom:draft_editor",
	"template": "editor",
	"rules": [
		{ "effect": "allow", "permission": "project:read" },
		{
			"effect": "allow",
			"permission": "project:update",
			"where": { "fact": "resource.status", "operator": "equals", "value": "draft" }
		}
	]
}
```

`project:manage_members` on the same template answers `CEILING_EXCEEDED` with that permission listed, because `project_editor` does not hold it.
