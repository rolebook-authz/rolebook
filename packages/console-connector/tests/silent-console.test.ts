import { describe, test } from "bun:test";
import * as connector from "../src/index.js";
import { cases } from "./silent-console.js";

/** silent-console.node.mjs runs the same cases on Node. */
describe("a console that stops answering", () => {
	for (const [name, run] of Object.entries(cases)) test(name, () => run(connector));
});
