// Runs every strict case through the published strict compiler. The cases and their expectations
// stay in strict-cases.json and strict-cases.mjs, which never run strict mode by themselves.
import assert from "node:assert/strict";
import { compileStrictPoint } from "../../dist/authoring.js";
import { checkCases } from "./strict-cases.mjs";
const count = checkCases(compileStrictPoint);
assert.equal(count.strictExecuted, count.baseline);
console.log(JSON.stringify(count, null, 2));
