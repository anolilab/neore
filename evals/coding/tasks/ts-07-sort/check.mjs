import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { sortTasks } = await load("src/index.ts");
const make = (id, title, due) => ({ id, title, done: false, tags: [], due });
const input = [make(1, "b", "2026-02-01"), make(2, "A"), make(3, "c", "2026-01-01"), make(4, "a", "2026-01-01")];
assert.deepEqual(sortTasks(input, "id").map((task) => task.id), [1, 2, 3, 4]);
assert.deepEqual(sortTasks(input, "title").map((task) => task.id), [2, 4, 1, 3]);
assert.deepEqual(sortTasks(input, "due").map((task) => task.id), [3, 4, 1, 2]);
assert.deepEqual(input.map((task) => task.id), [1, 2, 3, 4]);

pass();
