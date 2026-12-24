import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { filterByTag } = await load("src/filter.ts");
const make = (id, tags) => ({ id, title: "t", done: false, tags });
const tasks = [make(1, ["home"]), make(2, ["HOME"]), make(3, ["work"]), make(4, [])];
assert.deepEqual(filterByTag(tasks, "Home").map((task) => task.id), [1, 2]);
assert.deepEqual(filterByTag(tasks, "work").map((task) => task.id), [3]);
assert.deepEqual(filterByTag(tasks, "none"), []);

pass();
