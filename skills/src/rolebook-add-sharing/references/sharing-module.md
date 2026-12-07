# The app's sharing module

This stands for the app's module that calls `createProjectSharing` once and exports `sharing`. Import that real module; never copy this declaration into the app.

```ts file=authz/sharing-module.ts
import type { createProjectSharing } from "./sharing";

// Stands for the app module that calls createProjectSharing once at startup and exports the result.
export declare const sharing: ReturnType<typeof createProjectSharing>;
```
