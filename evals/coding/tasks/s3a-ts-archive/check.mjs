import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { TaskStore } = await load("src/store.ts");
const index = await load("src/index.ts");
const { summary } = await load("src/report.ts");
assert.equal(typeof index.filterCompleted, "function");
assert.equal(index.filterDone, undefined);
const store = new TaskStore();
const a = store.add("a");
store.add("b");
store.add("c");
assert.equal(a.archived, false);
assert.equal("done" in a, false);
assert.equal(store.complete(1).completed, true);
store.complete(3);
assert.equal(store.archive(3).archived, true);
assert.throws(() => store.archive(42), Error);
assert.deepEqual(store.list().map((task) => task.id), [1, 2]);
assert.deepEqual(store.list(true).map((task) => task.id), [1, 2, 3]);
assert.deepEqual(index.filterCompleted(store.list(true), true).map((task) => task.id), [1, 3]);
assert.equal(summary(store.list(true)), "1/2 done\n[x] 1 a\n[ ] 2 b");
assert.equal(index.isOverdue({ ...a, due: "2020-01-01", completed: false }, "2026-01-01"), true);

pass();
