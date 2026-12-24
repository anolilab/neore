import assert from "node:assert/strict";
import { test } from "node:test";

import { TaskStore } from "../src/index.ts";

test("a store hands out ids and finds tasks", () => {
  const store = new TaskStore();
  const task = store.add("buy milk", ["home"]);
  assert.equal(task.id, 1);
  assert.equal(store.get(1)?.title, "buy milk");
});
