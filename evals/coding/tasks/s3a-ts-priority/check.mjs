import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { TaskStore } = await load("src/store.ts");
const { formatTask } = await load("src/format.ts");
const { parseTask } = await load("src/parse.ts");
const { sortByPriority } = await load("src/index.ts");
const store = new TaskStore();
const a = store.add("a", [], undefined, 5);
const b = store.add("b");
const c = store.add("c", ["x"], "2026-01-01", 1);
assert.equal(a.priority, 5);
assert.equal(b.priority, 3);
const before = store.list().map((task) => task.id);
assert.deepEqual(sortByPriority(store.list()).map((task) => task.id), [3, 2, 1]);
assert.deepEqual(store.list().map((task) => task.id), before);
assert.equal(formatTask(c), "[ ] !! 3 c");
assert.equal(formatTask({ ...b, priority: 2 }), "[ ] ! 2 b");
assert.equal(formatTask(b), "[ ] 2 b");
assert.deepEqual(parseTask("fix !2 bug #ops"), { title: "fix bug", tags: ["ops"], priority: 2 });
assert.equal(parseTask("plain").priority, 3);
assert.deepEqual(parseTask("x !9"), { title: "x !9", tags: [], priority: 3 });

pass();
