import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { HELP, run, type Io } from "../src/cli.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { buildDestinations, MemoryDestination } from "../src/destinations.ts";
import { Router } from "../src/route.ts";

type Entry = Record<string, unknown>;

const line = (msg: string) => `level=info msg=${msg}`;

/** A router over `destinations` and `rules`; `append` fails for the paths in `brokenPaths` (for as long as they are in it) and `print` fails while `brokenScreen` is true. */
const setup = (destinations: Entry[], rules: Entry[] = [{ to: [String(destinations[0]?.name)], template: "{msg}" }]) => {
    const config = loadConfig(JSON.stringify({ destinations, rules }));
    const state = { appends: 0, brokenPaths: new Set<string>(), brokenScreen: false };
    const appended: [string, string][] = [];
    const printed: string[] = [];
    const built = buildDestinations(config, {
        append: (path, text) => {
            state.appends += 1;
            if (state.brokenPaths.has(path)) {
                throw new Error(`cannot write ${path}`);
            }
            appended.push([path, text]);
        },
        print: (text) => {
            if (state.brokenScreen) {
                throw new Error("the screen is gone");
            }
            printed.push(text);
        },
    });
    return { appended, built, printed, router: new Router(config, built), state };
};

const textOf = (appended: [string, string][], path: string) => appended.filter(([name]) => name === path).map(([, text]) => text).join("");

const disk = (extra: Entry = {}) => ({ name: "disk", kind: "file", path: "x.log", flushInterval: 100, ...extra });
const screen = (extra: Entry = {}) => ({ name: "screen", kind: "console", ...extra });

const message = (config: Record<string, unknown>): string => {
    try {
        loadConfig(JSON.stringify(config));
    } catch (error) {
        assert.ok(error instanceof ConfigError, "a ConfigError is expected");
        return error.message;
    }
    return assert.fail("a configuration error is expected");
};

test("hidden: onError is exactly drop or fallback:<name>, anything else names onError", () => {
    for (const bad of ["fallback:", "Drop", "drop ", "fallback", "ignore", 5]) {
        assert.match(message({ destinations: [screen({ onError: bad })], rules: [] }), /onError/, String(bad));
    }
    const ok = loadConfig(JSON.stringify({ destinations: [screen({ onError: "drop" })], rules: [] }));
    assert.equal(ok.destinations[0]?.onError, "drop");
});

test("hidden: a fallback that is not a destination names onError and the name", () => {
    const text = message({ destinations: [screen({ onError: "fallback:nowhere" })], rules: [] });
    assert.match(text, /onError/);
    assert.match(text, /nowhere/);
});

test("hidden: a fallback that can fail needs an onError of its own, a memory destination does not", () => {
    const text = message({ destinations: [disk({ onError: "fallback:screen" }), screen()], rules: [] });
    assert.match(text, /onError/);
    assert.match(text, /screen/);
    assert.match(message({ destinations: [screen({ onError: "fallback:other" }), disk()], rules: [] }), /onError/);
    assert.doesNotThrow(() => loadConfig(JSON.stringify({ destinations: [screen({ onError: "fallback:spare" }), { name: "spare", kind: "memory" }], rules: [] })));
    assert.doesNotThrow(() => loadConfig(JSON.stringify({ destinations: [screen({ onError: "fallback:other" }), { name: "other", kind: "console", onError: "drop" }], rules: [] })));
});

test("hidden: a cycle of fallbacks is a configuration error that shows the cycle", () => {
    const self = message({ destinations: [screen({ onError: "fallback:screen" })], rules: [] });
    assert.match(self, /onError/);
    assert.match(self, /screen -> screen/);
    const two = message({ destinations: [screen({ onError: "fallback:other" }), { name: "other", kind: "console", onError: "fallback:screen" }], rules: [] });
    assert.match(two, /onError/);
    assert.match(two, /screen -> other -> screen/);
});

test("hidden: a chain that only leads into a cycle is reported by the cycle alone", () => {
    const text = message({
        destinations: [
            { name: "d", kind: "console", onError: "fallback:b" },
            { name: "a", kind: "console", onError: "fallback:b" },
            { name: "b", kind: "console", onError: "fallback:c" },
            { name: "c", kind: "console", onError: "fallback:b" },
        ],
        rules: [],
    });
    assert.match(text, /b -> c -> b/);
    assert.doesNotMatch(text, /[ad] ->/);
});

test("hidden: two destinations may fall back to the same third one", () => {
    assert.doesNotThrow(() =>
        loadConfig(
            JSON.stringify({
                destinations: [
                    { name: "a", kind: "console", onError: "fallback:c" },
                    { name: "b", kind: "file", path: "b.log", onError: "fallback:c" },
                    { name: "c", kind: "console", onError: "drop" },
                ],
                rules: [],
            }),
        ),
    );
});

test("hidden: a console destination that fails a line drops it and counts it", () => {
    const { printed, router, state } = setup([screen({ onError: "drop" })]);
    assert.deepEqual(router.route(line("a"), 0), ["screen"]);
    state.brokenScreen = true;
    assert.deepEqual(router.route(line("b"), 1), ["screen"]);
    state.brokenScreen = false;
    assert.deepEqual(router.route(line("c"), 2), ["screen"]);
    assert.deepEqual(printed, ["a", "c"]);
    assert.deepEqual(router.stats, { read: 3, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, failed: 1 });
});

test("hidden: a line that reached the fallback counts as delivered once and not as failed", () => {
    const { built, router, state } = setup([screen({ onError: "fallback:spare" }), { name: "spare", kind: "memory" }], [{ to: ["screen"], template: "{msg}" }]);
    state.brokenScreen = true;
    router.route(line("a"), 0);
    router.route(line("b"), 1);
    assert.deepEqual((built.get("spare") as MemoryDestination).lines, ["a", "b"]);
    assert.deepEqual(router.stats, { read: 2, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, failed: 0 });
});

test("hidden: a line that every destination dropped is not unmatched", () => {
    const { router, state } = setup([screen({ onError: "drop" })], [{ when: "level>=warn", to: ["screen"], template: "{msg}" }]);
    state.brokenScreen = true;
    assert.deepEqual(router.route("level=warn msg=a", 0), ["screen"]);
    assert.deepEqual(router.route("level=debug msg=b", 1), []);
    assert.deepEqual(router.stats, { read: 2, unparsed: 0, tooLong: 0, delivered: 0, unmatched: 1, failed: 1 });
});

test("hidden: a failing fallback passes the line on to its own onError", () => {
    const { built, printed, router, state } = setup(
        [screen({ onError: "fallback:second" }), { name: "second", kind: "console", onError: "fallback:spare" }, { name: "spare", kind: "memory" }],
        [{ to: ["screen"], template: "{msg}" }],
    );
    state.brokenScreen = true;
    router.route(line("a"), 0);
    assert.deepEqual(printed, []);
    assert.deepEqual((built.get("spare") as MemoryDestination).lines, ["a"]);
    assert.deepEqual(router.stats, { read: 1, unparsed: 0, tooLong: 0, delivered: 1, unmatched: 0, failed: 0 });
    const last = setup([screen({ onError: "fallback:second" }), { name: "second", kind: "console", onError: "drop" }], [{ to: ["screen"], template: "{msg}" }]);
    last.state.brokenScreen = true;
    last.router.route(line("a"), 0);
    assert.deepEqual(last.router.stats, { read: 1, unparsed: 0, tooLong: 0, delivered: 0, unmatched: 0, failed: 1 });
});

test("hidden: a failed flush gives the fallback every line of the buffer, in order, once", () => {
    const { printed, router, state } = setup([disk({ onError: "fallback:spare" }), { name: "spare", kind: "console", onError: "drop" }], [{ to: ["disk"], template: "{msg}" }]);
    state.brokenPaths.add("x.log");
    assert.deepEqual(router.route(line("a"), 0), ["disk"]);
    assert.deepEqual(router.route(line("b"), 50), ["disk"]);
    assert.deepEqual(printed, []);
    assert.deepEqual(router.route(line("c"), 120), ["disk"]);
    assert.deepEqual(printed, ["a", "b", "c"]);
    assert.deepEqual(router.stats, { read: 3, unparsed: 0, tooLong: 0, delivered: 3, unmatched: 0, failed: 0 });
    router.route(line("d"), 130);
    router.close();
    assert.deepEqual(printed, ["a", "b", "c", "d"]);
    assert.deepEqual(router.stats, { read: 4, unparsed: 0, tooLong: 0, delivered: 4, unmatched: 0, failed: 0 });
});

test("hidden: a flush that failed is not written again when the file works again", () => {
    const { appended, printed, router, state } = setup([disk({ onError: "fallback:spare" }), { name: "spare", kind: "console", onError: "drop" }], [{ to: ["disk"], template: "{msg}" }]);
    state.brokenPaths.add("x.log");
    router.route(line("a"), 0);
    router.route(line("b"), 50);
    router.route(line("c"), 120);
    state.brokenPaths.clear();
    router.route(line("d"), 200);
    router.route(line("e"), 210);
    router.close();
    assert.deepEqual(printed, ["a", "b", "c"]);
    assert.equal(textOf(appended, "x.log"), "d\ne\n");
});

test("hidden: a dropped flush takes its lines out of delivered and into failed, and a later flush does not write them", () => {
    const { appended, router, state } = setup([disk({ onError: "drop" })], [{ to: ["disk"], template: "{msg}" }]);
    state.brokenPaths.add("x.log");
    router.route(line("a"), 0);
    router.route(line("b"), 50);
    assert.deepEqual(router.stats, { read: 2, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, failed: 0 });
    assert.deepEqual(router.route(line("c"), 120), ["disk"]);
    assert.deepEqual(router.stats, { read: 3, unparsed: 0, tooLong: 0, delivered: 0, unmatched: 0, failed: 3 });
    state.brokenPaths.clear();
    router.route(line("d"), 130);
    router.route(line("e"), 140);
    router.close();
    assert.equal(textOf(appended, "x.log"), "d\ne\n");
    assert.deepEqual(router.stats, { read: 5, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, failed: 3 });
});

test("hidden: a flush that fails while closing is handled too", () => {
    const { printed, router, state } = setup([disk({ flushInterval: 1000, onError: "fallback:spare" }), { name: "spare", kind: "console", onError: "drop" }], [{ to: ["disk"], template: "{msg}" }]);
    state.brokenPaths.add("x.log");
    router.route(line("a"), 0);
    router.route(line("b"), 1);
    assert.deepEqual(printed, []);
    router.close();
    assert.deepEqual(printed, ["a", "b"]);
    const dropped = setup([disk({ flushInterval: 1000, onError: "drop" })], [{ to: ["disk"], template: "{msg}" }]);
    dropped.state.brokenPaths.add("x.log");
    dropped.router.route(line("a"), 0);
    dropped.router.route(line("b"), 1);
    dropped.router.close();
    assert.deepEqual(dropped.router.stats, { read: 2, unparsed: 0, tooLong: 0, delivered: 0, unmatched: 0, failed: 2 });
});

test("hidden: close flushes a fallback that is listed before the destination that falls back to it", () => {
    const { appended, router, state } = setup(
        [{ name: "spare", kind: "file", path: "spare.log", flushInterval: 1000, onError: "drop" }, disk({ flushInterval: 1000, onError: "fallback:spare" })],
        [{ to: ["disk"], template: "{msg}" }],
    );
    state.brokenPaths.add("x.log");
    router.route(line("a"), 0);
    router.route(line("b"), 1);
    router.close();
    assert.equal(textOf(appended, "spare.log"), "a\nb\n");
    assert.equal(textOf(appended, "x.log"), "");
    assert.deepEqual(router.stats, { read: 2, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, failed: 0 });
});

test("hidden: close follows a chain of fallbacks that is listed in the wrong order", () => {
    const { appended, router, state } = setup(
        [
            { name: "last", kind: "file", path: "last.log", flushInterval: 1000, onError: "drop" },
            { name: "middle", kind: "file", path: "middle.log", flushInterval: 1000, onError: "fallback:last" },
            { name: "first", kind: "file", path: "first.log", flushInterval: 1000, onError: "fallback:middle" },
        ],
        [{ to: ["first"], template: "{msg}" }],
    );
    state.brokenPaths.add("first.log");
    state.brokenPaths.add("middle.log");
    router.route(line("a"), 0);
    router.route(line("b"), 1);
    router.route(line("c"), 2);
    router.close();
    assert.equal(textOf(appended, "last.log"), "a\nb\nc\n");
    assert.deepEqual(router.stats, { read: 3, unparsed: 0, tooLong: 0, delivered: 3, unmatched: 0, failed: 0 });
});

test("hidden: a fallback gets the failed lines with the now of the route call that was running", () => {
    const { appended, router, state } = setup([screen({ onError: "fallback:spare" }), { name: "spare", kind: "file", path: "s.log", flushInterval: 50, onError: "drop" }], [{ to: ["screen"], template: "{msg}" }]);
    state.brokenScreen = true;
    router.route(line("a"), 100);
    router.route(line("b"), 120);
    assert.deepEqual(appended, []);
    router.route(line("c"), 150);
    assert.deepEqual(appended, [["s.log", "a\nb\nc\n"]]);
});

test("hidden: without onError the error is thrown and a file destination keeps its buffer", () => {
    const { appended, router, state } = setup([disk()], [{ to: ["disk"], template: "{msg}" }]);
    state.brokenPaths.add("x.log");
    router.route(line("a"), 0);
    router.route(line("b"), 50);
    assert.throws(() => router.route(line("c"), 120), /cannot write x.log/);
    state.brokenPaths.clear();
    router.close();
    assert.deepEqual(appended, [["x.log", "a\nb\nc\n"]]);
    const plain = setup([screen()]);
    plain.state.brokenScreen = true;
    assert.throws(() => plain.router.route(line("a"), 0), /the screen is gone/);
});

test("hidden: the statistics have failed, at 0, as soon as a destination has an onError, and not before", () => {
    const without = setup([screen(), { name: "mem", kind: "memory" }]);
    without.router.route(line("a"), 0);
    assert.deepEqual(without.router.stats, { read: 1, unparsed: 0, tooLong: 0, delivered: 1, unmatched: 0 });
    const onMemory = setup([screen(), { name: "mem", kind: "memory", onError: "drop" }]);
    assert.deepEqual(onMemory.router.stats, { read: 0, unparsed: 0, tooLong: 0, delivered: 0, unmatched: 0, failed: 0 });
});

const harness = (files: Record<string, string>, stdin: string, broken: string[] = []) => {
    const printed: string[] = [];
    const errors: string[] = [];
    const appended: [string, string][] = [];
    const io: Io = {
        append: (path, text) => {
            if (broken.includes(path)) {
                throw new Error(`cannot write ${path}`);
            }
            appended.push([path, text]);
        },
        env: {},
        error: (text) => errors.push(text),
        now: () => 0,
        print: (text) => printed.push(text),
        readFile: (path) => files[path] ?? assert.fail(`no file ${path}`),
        stdin: () => stdin,
    };
    return { appended, errors, io, printed };
};

const fileConfig = (onError: string) => JSON.stringify({ destinations: [disk({ flushInterval: 1000, onError }), { name: "screen", kind: "console", onError: "drop" }], rules: [{ to: ["disk"], template: "{msg}" }] });

test("hidden: the program exits with 3 and says how many lines were not written, also when they failed while closing", () => {
    const many = harness({ "c.json": fileConfig("drop") }, "level=info msg=a\nlevel=info msg=b\nlevel=info msg=c\n", ["x.log"]);
    assert.equal(run(["--config", "c.json"], many.io), 3);
    assert.deepEqual(JSON.parse(many.printed.at(-1) ?? ""), { read: 3, unparsed: 0, tooLong: 0, delivered: 0, unmatched: 0, failed: 3 });
    assert.deepEqual(many.errors, ["relay: 3 lines not written"]);
    const one = harness({ "c.json": fileConfig("drop") }, "level=info msg=a\n", ["x.log"]);
    assert.equal(run(["--config", "c.json"], one.io), 3);
    assert.deepEqual(one.errors, ["relay: 1 line not written"]);
});

test("hidden: the program exits with 0 and says nothing more when the fallback wrote the lines", () => {
    const { errors, io, printed } = harness({ "c.json": fileConfig("fallback:screen") }, "level=info msg=a\nlevel=info msg=b\n", ["x.log"]);
    assert.equal(run(["--config", "c.json"], io), 0);
    assert.deepEqual(printed.slice(0, 2), ["a", "b"]);
    assert.deepEqual(JSON.parse(printed[2] ?? ""), { read: 2, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, failed: 0 });
    assert.equal(printed.length, 3);
    assert.deepEqual(errors, []);
    const healthy = harness({ "c.json": fileConfig("drop") }, "level=info msg=a\n");
    assert.equal(run(["--config", "c.json"], healthy.io), 0);
    assert.deepEqual(healthy.errors, []);
    assert.deepEqual(healthy.appended, [["x.log", "a\n"]]);
});

test("hidden: a configuration error about onError still exits with 1", () => {
    const { errors, io } = harness({ "c.json": JSON.stringify({ destinations: [screen({ onError: "fallback:screen" })], rules: [] }) }, "");
    assert.equal(run(["--config", "c.json"], io), 1);
    assert.match(errors[0] ?? "", /^relay: .*onError/);
});

test("hidden: the statistics without onError are printed as they always were", () => {
    const { errors, io, printed } = harness({ "c.json": JSON.stringify({ destinations: [screen()], rules: [{ to: ["screen"], template: "{msg}" }] }) }, "level=info msg=a\n");
    assert.equal(run(["--config", "c.json"], io), 0);
    assert.deepEqual(JSON.parse(printed[1] ?? ""), { read: 1, unparsed: 0, tooLong: 0, delivered: 1, unmatched: 0 });
    assert.deepEqual(errors, []);
});

test("hidden: the help lists the exit codes and names onError at 3", () => {
    const paragraph = /^exit codes:\n((?: {2}\d .*\n?)+)/m.exec(HELP)?.[1] ?? "";
    const rows = paragraph.split("\n").filter(Boolean);
    assert.deepEqual(rows.map((row) => row.trim()[0]), ["0", "1", "2", "3"]);
    assert.match(rows[3] ?? "", /onError/);
});

test("hidden: the documents and the sample show the setting", () => {
    const doc = readFileSync(new URL("../docs/config.md", import.meta.url), "utf8");
    assert.match(doc, /\bonError\b/);
    assert.match(doc, /fallback:/);
    assert.match(doc, /\bfailed\b/);
    const sample = readFileSync(new URL("../relay.sample.json", import.meta.url), "utf8");
    const config = loadConfig(sample);
    assert.ok(config.destinations.some((entry) => entry.onError !== undefined));
    const router = new Router(config, buildDestinations(config, { append: () => {}, print: () => {} }));
    assert.equal(router.stats.failed, 0);
});
