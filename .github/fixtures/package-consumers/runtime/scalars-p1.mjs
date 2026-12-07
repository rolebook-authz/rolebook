import assert from "node:assert/strict";
import { parseP1 } from "@rolebook/scalars-p1";

const limits = {
	maxBytes: 65536,
	maxDepth: 32,
	maxValues: 16384,
	maxObjectMembers: 4096,
	maxArrayEntries: 4096,
	maxStringBytes: 16384,
};
const parse = (text) => parseP1(new TextEncoder().encode(text), limits);

assert.deepEqual(parse("0.1"), { ok: true, value: 0.1 });
assert.deepEqual(parse("-0"), { ok: true, value: -0 });
assert.deepEqual(parse("5e-324"), { ok: true, value: Number.MIN_VALUE });
assert.deepEqual(parse("90071992547409910e-1"), { ok: true, value: Number.MAX_SAFE_INTEGER });
assert.equal(parse("9007199254740991.4").ok, false);
assert.equal(parse("1e-9999").ok, false);
assert.equal(parse('{"a":1,"\\u0061":2}').ok, false);
assert.equal(parse('"\\ud800"').ok, false);
