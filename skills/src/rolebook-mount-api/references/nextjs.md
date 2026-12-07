# Mount it in Next.js

Put the handlers in a catch-all route under the base path: `app/api/sharing/[...rolebook]/route.ts` for `/api/sharing`. Export only `POST` and `OPTIONS`. Next.js middleware is not a substitute for `getContext`.

```ts file=authz/next-sharing-route.ts
import { createSharingRouteHandlers } from "@rolebook/server/next";
import { apiSharing, getSharingContext, SHARING_BASE_PATH } from "./sharing-api";

// This file stands for app/api/sharing/[...rolebook]/route.ts.
export const { POST, OPTIONS } = createSharingRouteHandlers({
	basePath: SHARING_BASE_PATH,
	sharing: apiSharing,
	getContext: getSharingContext,
});
```
