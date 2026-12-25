import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { TaskStore } = await load("src/store.ts");
const store = new TaskStore();
store.add("a");
const updated = store.update(1, { title: "b", tags: ["x"], id: 99, done: true });
assert.equal(updated.title, "b");
assert.equal(updated.id, 1);
assert.deepEqual(updated.tags, ["x"]);
assert.equal(store.get(1).done, true);
assert.equal(store.get(99), undefined);
assert.throws(() => store.update(42, { title: "z" }), Error);

pass();
