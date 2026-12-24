// The silent-console cases on Node's own WebSocket, through the built connector
// (silent-console.test.ts runs them on Bun). Needs a build (`bun run build && bun run test:node`).
import { test } from "node:test";
import * as connector from "../dist/index.js";
import { cases } from "./silent-console.ts";

for (const [name, run] of Object.entries(cases)) test(name, () => run(connector));
