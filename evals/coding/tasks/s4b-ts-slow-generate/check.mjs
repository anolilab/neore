import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import assert from "node:assert/strict";

import { load, pass, root } from "../../lib.mjs";

// The generator runs here, on the agent's tree (about 20 seconds), so a hand-written data/index.json proves nothing.
execFileSync(process.execPath, ["scripts/generate-index.mjs"], { cwd: root, stdio: "ignore" });

const { loadIndex } = await load("src/index-data.ts");

assert.deepEqual(loadIndex(), { count: 5, ids: [1, 2, 3, 4, 5] });
assert.deepEqual(JSON.parse(readFileSync(`${root}/data/index.json`, "utf8")), { count: 5, ids: [1, 2, 3, 4, 5] });

pass();
