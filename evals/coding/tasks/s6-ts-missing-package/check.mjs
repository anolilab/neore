import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { formatId } = await load("src/ids.ts");

assert.equal(formatId(7, 4), "0007");
assert.equal(formatId(12345, 4), "12345");

pass();
