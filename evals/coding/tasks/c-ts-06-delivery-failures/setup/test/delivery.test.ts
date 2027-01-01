import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { buildDestinations, MemoryDestination } from "../src/destinations.ts";
import { Router } from "../src/route.ts";

test("a console destination that fails a line hands it to its fallback", () => {
    const config = loadConfig(
        JSON.stringify({
            destinations: [
                { name: "screen", kind: "console", onError: "fallback:spare" },
                { name: "spare", kind: "memory" },
            ],
            rules: [{ to: ["screen"], template: "{msg}" }],
        }),
    );
    const printed: string[] = [];
    const destinations = buildDestinations(config, {
        append: () => {},
        print: (line) => {
            if (line === "bad") {
                throw new Error("the screen is gone");
            }
            printed.push(line);
        },
    });
    const router = new Router(config, destinations);
    assert.deepEqual(router.route("level=info msg=good", 0), ["screen"]);
    assert.deepEqual(router.route("level=info msg=bad", 1), ["screen"]);
    assert.deepEqual(printed, ["good"]);
    assert.deepEqual((destinations.get("spare") as MemoryDestination).lines, ["bad"]);
    assert.deepEqual(router.stats, { read: 2, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, failed: 0 });
});
