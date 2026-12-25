import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { buildDestinations, FileDestination, MemoryDestination } from "../src/destinations.ts";
import { Router } from "../src/route.ts";

const config = loadConfig(
    JSON.stringify({
        destinations: [
            { name: "all", kind: "memory" },
            { name: "errors", kind: "memory" },
            { name: "disk", kind: "file", path: "x.log", flushInterval: 100 },
        ],
        rules: [
            { to: ["all"], template: "{level}:{msg}" },
            { when: "level>=error", to: ["errors", "disk"], template: "{msg} @ {host|\"nowhere\"}" },
        ],
        maxLineLength: 80,
    }),
);

const setup = () => {
    const appended: [string, string][] = [];
    const destinations = buildDestinations(config, { append: (path, text) => appended.push([path, text]), print: () => {} });
    return { appended, destinations, router: new Router(config, destinations) };
};

test("a line goes to every matching rule", () => {
    const { destinations, router } = setup();
    assert.deepEqual(router.route("level=error msg=boom host=a1", 0), ["all", "errors", "disk"]);
    assert.deepEqual(router.route("level=info msg=fine", 1), ["all"]);
    assert.deepEqual((destinations.get("all") as MemoryDestination).lines, ["error:boom", "info:fine"]);
    assert.deepEqual((destinations.get("errors") as MemoryDestination).lines, ["boom @ a1"]);
});

test("statistics", () => {
    const { router } = setup();
    router.route("level=error msg=boom", 0);
    router.route("not a log line", 0);
    router.route(`level=info msg=${"x".repeat(100)}`, 0);
    assert.deepEqual(router.stats, { read: 3, unparsed: 1, tooLong: 1, delivered: 3, unmatched: 0 });
});

test("a file destination flushes by age and on close", () => {
    const { appended, destinations, router } = setup();
    const disk = destinations.get("disk") as FileDestination;
    router.route("level=error msg=one", 0);
    router.route("level=error msg=two", 50);
    assert.deepEqual(appended, []);
    router.route("level=error msg=three", 120);
    assert.deepEqual(appended, [["x.log", "one @ nowhere\ntwo @ nowhere\nthree @ nowhere\n"]]);
    router.route("level=error msg=four", 130);
    router.close();
    assert.equal(appended.length, 2);
    assert.ok(disk instanceof FileDestination);
});

test("a file destination needs a path", () => {
    const bad = loadConfig(JSON.stringify({ destinations: [{ name: "d", kind: "file" }], rules: [] }));
    assert.throws(() => buildDestinations(bad, { append: () => {}, print: () => {} }), /needs a path/);
});

test("the top-level flush interval is the default of a file destination", () => {
    const base = { destinations: [{ name: "d", kind: "file", path: "y.log" }], rules: [{ to: ["d"] }] };
    const appended: string[] = [];
    const quick = loadConfig(JSON.stringify({ ...base, flushInterval: 10 }));
    const destinations = buildDestinations(quick, { append: (_path, text) => appended.push(text), print: () => {} });
    const router = new Router(quick, destinations);
    router.route("level=info msg=a", 0);
    router.route("level=info msg=b", 11);
    assert.equal(appended.length, 1);
});
