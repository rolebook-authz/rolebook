import {
	type AllowedScopesResult,
	allowedScopes,
	type AuthorizationScopeFilterRequest,
	type Authorizer,
	type BoundAuthorizer,
	createAuthorizer,
	definePolicy,
	type DescendantScopeGrant,
	type ScopedAuthorizer,
	type ScopedBoundAuthorizer,
	type ScopeFilterInvalidCode,
	type ScopeFilterRequest,
} from "../src/index.js";
import type { RolebookLocals, ScopedRolebookLocals } from "../src/middleware/express.js";
import type { RolebookRequest, ScopedRolebookRequest } from "../src/middleware/fastify.js";
import type { RolebookEnv, ScopedRolebookEnv } from "../src/middleware/hono.js";

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read"] },
		task: { parent: "project", actions: ["read", "update"] },
	},
	roles: {
		member: { scope: "workspace", rules: [{ effect: "allow", permission: "task:read" }] },
	},
});
type Permission = "workspace:read" | "project:read" | "task:read" | "task:update";
type Scope = "workspace" | "project" | "task";

const authorizer = createAuthorizer(policy);
const scoped: ScopedAuthorizer<"member", Permission, Scope> = authorizer;
// The scoped authorizer is still a plain authorizer, so existing annotations keep compiling.
const plainAuthorizer: Authorizer<"member", Permission> = authorizer;
void scoped;
void plainAuthorizer;

const bound = authorizer.bind({ subject: { type: "user", id: "u1" }, assignments: [] });
const scopedBound: ScopedBoundAuthorizer<Permission, Scope> = bound;
const plainBound: BoundAuthorizer<Permission> = bound;
void scopedBound;
void plainBound;

const result: AllowedScopesResult = bound.allowedScopes({
	permission: "task:read",
	scopeType: "project",
});
bound.allowedScopes({ permission: "task:read", scopeType: "workspace", field: undefined });
// @ts-expect-error the scope type must be a declared resource type
bound.allowedScopes({ permission: "task:read", scopeType: "folder" });
// @ts-expect-error wildcard permissions are never requests
bound.allowedScopes({ permission: "task:*", scopeType: "project" });

if (result.kind === "invalid") {
	const code: ScopeFilterInvalidCode = result.code;
	void code;
} else if (result.kind === "broad") {
	const below: readonly DescendantScopeGrant[] = result.descendantScopes;
	const ids: readonly string[] = result.scopeIds;
	const flag: boolean = result.includesDescendants;
	void below;
	void ids;
	void flag;
}

const oneShot: AuthorizationScopeFilterRequest<"member", Permission, Scope> = {
	subject: { type: "user", id: "u1" },
	assignments: [],
	permission: "task:read",
	scopeType: "workspace",
};
allowedScopes(policy, oneShot);
authorizer.allowedScopes(oneShot);
allowedScopes(policy, {
	subject: { type: "user", id: "u1" },
	assignments: [],
	permission: "task:read",
	// @ts-expect-error the scope type must be a declared resource type
	scopeType: "folder",
});
const request: ScopeFilterRequest = { permission: "x:y", scopeType: "x" };
void request;

// A hand-written `BoundAuthorizer` test double still satisfies the unchanged middleware types.
declare const handWritten: BoundAuthorizer<Permission>;
const env: RolebookEnv<typeof policy>["Variables"]["authorization"] = handWritten;
const locals: RolebookLocals<typeof policy>["authorization"] = handWritten;
const fastify: RolebookRequest<typeof policy>["authorization"] = handWritten;
void env;
void locals;
void fastify;

// The scoped variants carry `allowedScopes` and still fit where the plain ones are expected.
declare const scopedEnv: ScopedRolebookEnv<typeof policy>["Variables"]["authorization"];
declare const scopedLocals: ScopedRolebookLocals<typeof policy>["authorization"];
declare const scopedFastify: ScopedRolebookRequest<typeof policy>["authorization"];
scopedEnv.allowedScopes({ permission: "task:read", scopeType: "project" });
scopedLocals.allowedScopes({ permission: "task:read", scopeType: "project" });
scopedFastify?.allowedScopes({ permission: "task:read", scopeType: "project" });
const envFromScoped: RolebookEnv<typeof policy>["Variables"]["authorization"] = scopedEnv;
const localsFromScoped: RolebookLocals<typeof policy>["authorization"] = scopedLocals;
const fastifyFromScoped: RolebookRequest<typeof policy>["authorization"] = scopedFastify;
void envFromScoped;
void localsFromScoped;
void fastifyFromScoped;
// @ts-expect-error a plain bound authorizer has no `allowedScopes`
const missing: ScopedRolebookEnv<typeof policy>["Variables"]["authorization"] = handWritten;
void missing;
// The bound authorizer `createAuthorizer` returns fits the scoped middleware types too.
const fromRuntime: ScopedRolebookEnv<typeof policy>["Variables"]["authorization"] = bound;
void fromRuntime;
