# Core authorization middleware

`@rolebook/core/middleware/hono`, `@rolebook/core/middleware/express` and `@rolebook/core/middleware/fastify` adapt the embedded TypeScript Core evaluator to a framework. They perform no HTTP calls. Python, Go and Rust Sharing SDKs instead call an application's mounted Sharing HTTP handler; their integration recipes are a separate concern.

## Express 5

The application needs `@rolebook/core` and Express 5; TypeScript applications also need `@types/express`. Rolebook is not on npm yet, and the npm package named `rolebook` is an unrelated project, so do not install it. Express is an optional peer: importing `@rolebook/core` alone does not import or require Express. The Express adapter imports only Express types and has no Hono runtime dependency.

```ts
import express from "express";
import { createRolebookMiddleware } from "@rolebook/core/middleware/express";

const app = express();
// policy, authenticateSession, loadBinding and loadTrustedDocument are application-owned.
app.use(authenticateSession);
const middleware = createRolebookMiddleware({
  policy,
  getBinding: async (request) => loadBinding(request),
});
app.get("/documents/:id",
  middleware.requirePermission(async (request) => ({
    permission: "document:read",
    resource: await loadTrustedDocument(request.params.id),
  })),
  (_request, response) => response.json({ ok: true }),
);
// Install after routes. Express identifies error handlers by all four arguments.
app.use(middleware.onError);
// Install your application's ordinary error handler after this one.
```

Authenticate first, then load scoped assignments from an authoritative source. Load the resource and its complete ancestry through your application's trusted database path, scoped to the authenticated tenant. A route ID is a lookup selector, not proof of ownership or ancestry. The adapter does not authenticate sessions or infer a binding from headers, `request.user`, `request.authorization`, or `response.locals`.

A successful binding is exposed as `response.locals.authorization` for downstream `check()` and `enforce()` calls. Use `Response<Body, RolebookLocals<typeof policy>>` to retain the policy's concrete permission types. This is output for the application: the adapter never reads it back to authorize subsequent checks.

Missing bindings return JSON `{ "error": "Unauthorized" }` with 401; denials return `{ "error": "Forbidden" }` with 403. `onUnauthorized(request, response)` and `onForbidden(request, response)` can replace those responses and must finish the response themselves. Both may be asynchronous. Unexpected binding/resolver/response errors flow to Express's native error pipeline. `onError` maps downstream `AuthorizationError` to the forbidden response and delegates other errors; it always delegates once headers have been sent. Mounting it after routes is required for downstream `enforce()` failures to become 403.

Evaluator faults remain closed denials (403); pass `onEvaluationFault` for diagnostics without changing that security behavior.

## Fastify 5

The application needs `@rolebook/core` (not on npm yet; see above) and Fastify 5. Fastify includes its TypeScript declarations. It is an optional peer and is imported only as types by the adapter, so Core consumers gain no framework runtime dependency.

```ts
import Fastify from "fastify";
import { createRolebookMiddleware, type RolebookRequest } from "@rolebook/core/middleware/fastify";

const app = Fastify();
// Install an application error handler on the parent if desired.
app.register(async (routes) => {
  // Authentication precedes authorization. These functions and policy are application-owned.
  routes.addHook("onRequest", authenticateSession);
  routes.decorateRequest("authorization", undefined);
  const middleware = createRolebookMiddleware({ policy, getBinding: loadBinding });
  routes.setErrorHandler(middleware.onError);
  routes.get("/documents/:id", {
    preHandler: middleware.requirePermission(async (request) => ({
      permission: "document:read",
      resource: await loadTrustedDocument(request),
    })),
  }, async (request: RolebookRequest<typeof policy>) => {
    // authorization is optional in the type because a request also exists before preHandler.
    return { ok: true };
  });
});
```

Use `requirePermission` as an async `preHandler`, after authentication and request parsing/validation. The adapter writes `request.authorization` for downstream checks; `RolebookRequest<typeof policy>` preserves concrete permission types without globally augmenting all Fastify requests. Predeclaring that output with `decorateRequest` is optional. The adapter never reads a decorated authorization or arbitrary request identity back as authority.

Install `onError` with **`setErrorHandler`**, not the Fastify `onError` hook. It maps downstream `AuthorizationError` to 403, leaves already-sent replies untouched, and rethrows unrelated failures to the parent/default error handler. Register it inside the same plugin scope as the protected routes; sibling scopes retain their own error behavior. Missing bindings return 401, and policy denials or evaluator faults return 403. `onEvaluationFault` reports internal evaluator failures without changing the denial.

Custom `onUnauthorized(request, reply)` and `onForbidden(request, reply)` responders may be asynchronous and must finish the reply before resolving (always return or await `reply.send(...)`, including when hooks send asynchronously). Returning without finishing throws into Fastify's error pipeline, preventing the protected handler from running. Responder and loader failures remain distinct server errors rather than successful authorization. Returning a reply without calling `send()` leaves the request waiting for completion. Already-sent replies are not rewritten.

## Binding lifetime

All three adapters call `getBinding` for each permission check by default, including stacked checks. Opt into `reuseBindingPerRequest: true` only when identity and assignments are invariant for the entire request. A private WeakMap retains successful or pending loads within one middleware instance and one request; missing/rejected loads are evicted. Different requests and middleware instances cannot share this cache, and forged request/context fields cannot populate it.

Reuse means later checks keep the first identity and assignments even if intervening middleware changes them. Do not enable it when bindings depend on route parameters unavailable to earlier checks, tenant switches, or identity step-down. This is request-local reuse, not a policy-decision cache.

The reusable framework contract is exercised in `tests/v4-adapter-contract.test.ts` against Hono, real Express HTTP requests and the Fastify injection pipeline, covering denial, missing identity, forged fields, binding freshness, reuse, concurrent requests and loader failure. Express-specific tests also cover asynchronous resolver/downstream errors, headers already sent and overlapping checks. Fastify-specific tests cover error-handler encapsulation, already-sent replies, fail-closed responders and asynchronous send hooks. New framework adapters must pass the same contract.
