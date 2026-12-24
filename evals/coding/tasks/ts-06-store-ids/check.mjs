import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { TaskStore } = await load("src/store.ts");
const store = new TaskStore();
store.add("a");
store.add("b");
store.add("c");
assert.equal(store.remove(2), true);
assert.equal(store.remove(2), false);
assert.equal(store.remove(99), false);
assert.equal(store.add("d").id, 4);
assert.deepEqual(store.list().map((task) => task.id), [1, 3, 4]);

pass();
