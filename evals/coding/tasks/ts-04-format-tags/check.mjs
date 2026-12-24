import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { formatList, formatTask } = await load("src/format.ts");
const make = (id, title, done, tags) => ({ id, title, done, tags });
assert.equal(formatTask(make(3, "buy milk", true, ["home", "errand"])), "[x] 3 buy milk #home #errand");
assert.equal(formatTask(make(1, "plain", false, [])), "[ ] 1 plain");
const input = [make(2, "b", false, ["t"]), make(1, "a", false, [])];
assert.equal(formatList(input), "[ ] 1 a\n[ ] 2 b #t");
assert.deepEqual(input.map((task) => task.id), [2, 1]);

pass();
