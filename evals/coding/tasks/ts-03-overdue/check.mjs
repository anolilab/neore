import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { isOverdue } = await load("src/dates.ts");
const task = (due, done = false) => ({ id: 1, title: "t", done, tags: [], due });
assert.equal(isOverdue(task("2026-01-10"), "2026-01-10"), false);
assert.equal(isOverdue(task("2026-01-10"), "2026-01-11"), true);
assert.equal(isOverdue(task("2026-01-10"), "2026-01-09"), false);
assert.equal(isOverdue(task("2026-01-01", true), "2026-02-01"), false);
assert.equal(isOverdue(task(undefined), "2026-02-01"), false);

pass();
