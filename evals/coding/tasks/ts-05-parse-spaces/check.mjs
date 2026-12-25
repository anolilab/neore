import assert from "node:assert/strict";

import { load, pass } from "../../lib.mjs";

const { parseTask } = await load("src/parse.ts");
assert.deepEqual(parseTask("  buy   milk #home  #home #  #errand "), { title: "buy milk", tags: ["home", "errand"] });
assert.deepEqual(parseTask("plain"), { title: "plain", tags: [] });
assert.deepEqual(parseTask("#only"), { title: "", tags: ["only"] });

pass();
