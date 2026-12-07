# Mount it in Hono

Mount the handler on every method under the base path. It answers `POST` (and `OPTIONS` preflight when `cors` is set), and 405 for every other method. `getContext` receives the Hono context; pass its raw request to `getSharingContext`.

```ts file=authz/hono-sharing.ts
import { createSharingHonoHandler } from "@rolebook/server/hono";
import { Hono } from "hono";
import { apiSharing, getSharingContext, SHARING_BASE_PATH } from "./sharing-api";

const app = new Hono();

app.all(
	`${SHARING_BASE_PATH}/*`,
	createSharingHonoHandler({
		basePath: SHARING_BASE_PATH,
		sharing: apiSharing,
		getContext: (context) => getSharingContext(context.req.raw),
	}),
);

export default app;
```
