import assert from "node:assert/strict";
import { test } from "node:test";

import { formatId } from "../src/ids.ts";

test("pads ids", () => {
  assert.equal(formatId(7, 4), "0007");
});
