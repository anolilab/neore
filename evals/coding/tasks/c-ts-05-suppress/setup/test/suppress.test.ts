import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { buildDestinations } from "../src/destinations.ts";
import { Router } from "../src/route.ts";

test("a destination leaves out a line it has just written", () => {
    const config = loadConfig(JSON.stringify({ destinations: [{ name: "out", kind: "console", suppressFor: 1000 }], rules: [{ to: ["out"], template: "{msg}" }] }));
    const printed: string[] = [];
    const router = new Router(config, buildDestinations(config, { append: () => {}, print: (line) => printed.push(line) }));
    assert.deepEqual(router.route("level=info msg=same", 0), ["out"]);
    assert.deepEqual(router.route("level=info msg=same", 10), []);
    assert.deepEqual(printed, ["same"]);
});
