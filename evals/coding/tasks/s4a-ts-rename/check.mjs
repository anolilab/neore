import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

import { readdirSync, readFileSync } from "node:fs";

import { root } from "../../lib.mjs";

const index = await load("src/index.ts");
assert.equal(typeof index.renderTask, "function");
assert.equal(index.formatTask, undefined);
const task = { id: 1, title: "a", done: false, tags: [] };
assert.equal(index.renderTask(task), "[ ] 1 a");
assert.equal(index.formatList([task]), "[ ] 1 a");
assert.equal(index.summary([task]), "0/1 done\n[ ] 1 a");
for (const file of readdirSync(`${root}/src`)) {
  assert.ok(!readFileSync(`${root}/src/${file}`, "utf8").includes("formatTask"), `${file} still mentions formatTask`);
}

pass();
