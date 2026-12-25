import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

import { readdirSync, readFileSync } from "node:fs";

import { root } from "../../lib.mjs";

const expected = {};
for (const file of readdirSync(`${root}/src`).sort()) {
  const text = readFileSync(`${root}/src/${file}`, "utf8");
  expected[`src/${file}`] = [...text.matchAll(/^export (?:const|function|class|interface|type) (\w+)/gm)].map((match) => match[1]).sort();
}
assert.deepEqual(JSON.parse(readFileSync(`${root}/docs/exports.json`, "utf8")), expected);
assert.ok(Object.values(expected).some((names) => names.length > 0));

pass();
