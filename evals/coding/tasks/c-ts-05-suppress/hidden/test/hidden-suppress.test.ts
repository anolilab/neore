import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { HELP, run, type Io } from "../src/cli.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { buildDestinations } from "../src/destinations.ts";
import { Router } from "../src/route.ts";

type Destination = Record<string, unknown>;

const setup = (config: Record<string, unknown>, env: Record<string, string> = {}) => {
    const loaded = loadConfig(JSON.stringify(config), env);
    const printed: string[] = [];
    const appended: [string, string][] = [];
    const router = new Router(loaded, buildDestinations(loaded, { append: (path, text) => appended.push([path, text]), print: (line) => printed.push(line) }));
    return { appended, printed, router };
};

const console1 = (extra: Destination = {}) => ({ name: "out", kind: "console", ...extra });
const rule = { to: ["out"], template: "{msg}" };
const line = (msg: string) => `level=info msg=${msg}`;

test("hidden: a repeat inside the window is left out, one after it is written", () => {
    const { printed, router } = setup({ destinations: [console1({ suppressFor: 100 })], rules: [rule] });
    assert.deepEqual(router.route(line("a"), 0), ["out"]);
    assert.deepEqual(router.route(line("a"), 99), []);
    assert.deepEqual(router.route(line("a"), 100), ["out"]);
    assert.deepEqual(printed, ["a", "a (+1 suppressed)"]);
});

test("hidden: the window starts at a write, not at a repeat that was left out", () => {
    const { printed, router } = setup({ destinations: [console1({ suppressFor: 100 })], rules: [rule] });
    for (const now of [0, 60, 99, 130, 200, 230]) {
        router.route(line("a"), now);
    }
    assert.deepEqual(printed, ["a", "a (+2 suppressed)", "a (+1 suppressed)"]);
});

test("hidden: the note counts the repeats since the last write and starts again from zero", () => {
    const { printed, router } = setup({ destinations: [console1({ suppressFor: 10 })], rules: [rule] });
    for (const now of [0, 1, 2, 3, 20, 25, 40]) {
        router.route(line("a"), now);
    }
    assert.deepEqual(printed, ["a", "a (+3 suppressed)", "a (+1 suppressed)"]);
});

test("hidden: texts are compared as rendered, exactly, and a different text is its own", () => {
    const { printed, router } = setup({ destinations: [console1({ suppressFor: 100 })], rules: [{ to: ["out"], template: "{level}:{msg}" }] });
    router.route("level=info msg=a", 0);
    router.route("level=warn msg=a", 1);
    router.route("level=info msg=a extra=1", 2);
    router.route("level=info msg=A", 3);
    assert.deepEqual(printed, ["info:a", "warn:a", "info:A"]);
});

test("hidden: every destination decides for itself", () => {
    const { printed, router } = setup({
        destinations: [console1({ suppressFor: 100 }), { name: "plain", kind: "console" }, { name: "fast", kind: "console", suppressFor: 5 }],
        rules: [{ to: ["out", "plain", "fast"], template: "{msg}" }],
    });
    assert.deepEqual(router.route(line("a"), 0), ["out", "plain", "fast"]);
    assert.deepEqual(router.route(line("a"), 3), ["plain"]);
    assert.deepEqual(router.route(line("a"), 10), ["plain", "fast"]);
    assert.equal(printed.length, 6);
});

test("hidden: a destination's own value wins over the top-level one, and 0 turns it off", () => {
    const { printed, router } = setup({
        destinations: [console1({ suppressFor: 0 }), { name: "second", kind: "console" }],
        rules: [{ to: ["out", "second"], template: "{msg}" }],
        suppressFor: 100,
    });
    assert.deepEqual(router.route(line("a"), 0), ["out", "second"]);
    assert.deepEqual(router.route(line("a"), 1), ["out"]);
    assert.deepEqual(printed, ["a", "a", "a"]);
});

test("hidden: the top-level value is the default of every kind of destination", () => {
    const { appended, printed, router } = setup({
        destinations: [console1(), { name: "disk", kind: "file", path: "x.log", flushInterval: 1 }, { name: "mem", kind: "memory" }],
        rules: [{ to: ["out", "disk", "mem"], template: "{msg}" }],
        suppressFor: 50,
    });
    assert.deepEqual(router.route(line("a"), 0), ["out", "disk", "mem"]);
    assert.deepEqual(router.route(line("a"), 10), []);
    router.close();
    assert.deepEqual(printed, ["a", "a (+1 suppressed)"]);
    assert.deepEqual(appended, [["x.log", "a\na (+1 suppressed)\n"]]);
});

test("hidden: a file destination buffers only what was written", () => {
    const { appended, router } = setup({ destinations: [{ name: "disk", kind: "file", path: "x.log", flushInterval: 1000, suppressFor: 500 }], rules: [{ to: ["disk"], template: "{msg}" }] });
    router.route(line("a"), 0);
    router.route(line("a"), 100);
    router.route(line("b"), 200);
    router.route(line("a"), 600);
    router.close();
    assert.deepEqual(appended, [["x.log", "a\nb\na (+1 suppressed)\n"]]);
});

test("hidden: a destination remembers 1000 texts and forgets the one written longest ago", () => {
    const { printed, router } = setup({ destinations: [console1({ suppressFor: 1_000_000 })], rules: [rule] });
    for (let number = 0; number < 1001; number += 1) {
        router.route(line(`m${number}`), number);
    }
    printed.length = 0;
    router.route(line("m1"), 2000);
    router.route(line("m0"), 2001);
    router.route(line("m1000"), 2002);
    assert.deepEqual(printed, ["m0"]);
});

test("hidden: delivered counts what was written, a suppressed line is not unmatched", () => {
    const { router } = setup({ destinations: [console1({ suppressFor: 100 })], rules: [rule] });
    router.route(line("a"), 0);
    router.route(line("a"), 1);
    router.route(line("a"), 2);
    router.route("not a line", 3);
    assert.deepEqual(router.stats, { read: 4, unparsed: 1, tooLong: 0, delivered: 1, unmatched: 0, suppressed: 2 });
});

test("hidden: the statistics look as they always did when nothing suppresses", () => {
    const { router } = setup({ destinations: [console1()], rules: [rule] });
    router.route(line("a"), 0);
    router.route(line("a"), 1);
    assert.deepEqual(router.stats, { read: 2, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0 });
    assert.equal("suppressed" in router.stats, false);
    const zero = setup({ destinations: [console1({ suppressFor: 0 })], rules: [rule] });
    zero.router.route(line("a"), 0);
    assert.equal("suppressed" in zero.router.stats, false);
});

test("hidden: the statistics have suppressed, at 0, once a destination can suppress", () => {
    const { router } = setup({ destinations: [console1({ suppressFor: 10 })], rules: [rule] });
    router.route(line("a"), 0);
    assert.deepEqual(router.stats, { read: 1, unparsed: 0, tooLong: 0, delivered: 1, unmatched: 0, suppressed: 0 });
});

test("hidden: a negative value is a configuration error that names the key", () => {
    assert.throws(() => loadConfig(JSON.stringify({ destinations: [console1({ suppressFor: -1 })], rules: [] })), (error: unknown) => error instanceof ConfigError && /suppressFor/.test(error.message));
    assert.throws(() => loadConfig(JSON.stringify({ destinations: [console1()], rules: [], suppressFor: -5 })), (error: unknown) => error instanceof ConfigError && /suppressFor/.test(error.message));
    assert.throws(() => loadConfig(JSON.stringify({ destinations: [console1({ suppressFor: "soon" })], rules: [] })), ConfigError);
});

test("hidden: the environment sets the top-level value and may set it to 0", () => {
    const base = { destinations: [console1()], rules: [] };
    assert.equal(loadConfig(JSON.stringify(base), { RELAY_SUPPRESS_FOR: "250" }).suppressFor, 250);
    assert.equal(loadConfig(JSON.stringify({ ...base, suppressFor: 500 }), { RELAY_SUPPRESS_FOR: "0" }).suppressFor, 0);
    assert.equal(loadConfig(JSON.stringify(base), {}).suppressFor, 0);
    for (const bad of ["-1", "soon", "", " "]) {
        assert.throws(() => loadConfig(JSON.stringify(base), { RELAY_SUPPRESS_FOR: bad }), (error: unknown) => error instanceof ConfigError && /RELAY_SUPPRESS_FOR/.test(error.message), bad);
    }
});

test("hidden: the other two variables still need a positive number", () => {
    const base = { destinations: [console1()], rules: [] };
    for (const name of ["RELAY_FLUSH_INTERVAL", "RELAY_MAX_LINE_LENGTH"]) {
        assert.throws(() => loadConfig(JSON.stringify(base), { [name]: "0" }), (error: unknown) => error instanceof ConfigError && error.message.includes(name));
    }
    assert.equal(loadConfig(JSON.stringify(base), { RELAY_FLUSH_INTERVAL: "7" }).flushInterval, 7);
});

const harness = (files: Record<string, string>, stdin = "", env: Record<string, string> = {}) => {
    const printed: string[] = [];
    const errors: string[] = [];
    const io: Io = {
        append: () => {},
        env,
        error: (text) => errors.push(text),
        now: () => 0,
        print: (text) => printed.push(text),
        readFile: (path) => files[path] ?? "",
        stdin: () => stdin,
    };
    return { errors, io, printed };
};

test("hidden: the program prints the statistics with suppressed, and the help names the setting", () => {
    const config = JSON.stringify({ destinations: [console1({ suppressFor: 1000 })], rules: [rule] });
    const { io, printed } = harness({ "c.json": config }, "level=info msg=a\nlevel=info msg=a\nlevel=info msg=b\n");
    assert.equal(run(["--config", "c.json"], io), 0);
    assert.deepEqual(printed.slice(0, 3), ["a", "b", "a (+1 suppressed)"]);
    assert.deepEqual(JSON.parse(printed[3] ?? ""), { read: 3, unparsed: 0, tooLong: 0, delivered: 2, unmatched: 0, suppressed: 1 });
    assert.match(HELP, /suppressFor/);
    assert.match(HELP, /RELAY_SUPPRESS_FOR/);
});

test("hidden: the environment reaches the program", () => {
    const config = JSON.stringify({ destinations: [console1()], rules: [rule] });
    const { io, printed } = harness({ "c.json": config }, "level=info msg=a\nlevel=info msg=a\n", { RELAY_SUPPRESS_FOR: "1000" });
    assert.equal(run(["--config", "c.json"], io), 0);
    assert.deepEqual(printed.slice(0, 2), ["a", "a (+1 suppressed)"]);
    assert.equal(JSON.parse(printed[2] ?? "").suppressed, 1);
});

test("hidden: close writes the pending counts, in the order the texts were last written", () => {
    const { printed, router } = setup({ destinations: [console1({ suppressFor: 100 })], rules: [rule] });
    for (const [text, now] of [["a", 0], ["b", 1], ["a", 2], ["b", 3], ["b", 4], ["c", 5]] as const) {
        router.route(line(text), now);
    }
    assert.deepEqual(printed, ["a", "b", "c"]);
    router.close();
    assert.deepEqual(printed, ["a", "b", "c", "a (+1 suppressed)", "b (+2 suppressed)"]);
    assert.deepEqual(router.stats, { read: 6, unparsed: 0, tooLong: 0, delivered: 3, unmatched: 0, suppressed: 3 });
});

test("hidden: a file destination flushes the closing lines with the rest", () => {
    const { appended, router } = setup({ destinations: [{ name: "disk", kind: "file", path: "x.log", flushInterval: 1000, suppressFor: 500 }], rules: [{ to: ["disk"], template: "{msg}" }] });
    router.route(line("a"), 0);
    router.route(line("a"), 100);
    router.route(line("b"), 200);
    router.close();
    assert.deepEqual(appended, [["x.log", "a\nb\na (+1 suppressed)\n"]]);
});

test("hidden: nothing is added at close when nothing was left out", () => {
    const { printed, router } = setup({ destinations: [console1({ suppressFor: 100 })], rules: [rule] });
    router.route(line("a"), 0);
    router.route(line("a"), 500);
    router.close();
    assert.deepEqual(printed, ["a", "a"]);
});

test("hidden: the program says on the error output how many lines were left out", () => {
    const config = JSON.stringify({ destinations: [console1({ suppressFor: 1000 })], rules: [rule] });
    const one = harness({ "c.json": config }, "level=info msg=a\nlevel=info msg=a\n");
    assert.equal(run(["--config", "c.json"], one.io), 0);
    assert.deepEqual(one.errors, ["relay: 1 line suppressed"]);
    const two = harness({ "c.json": config }, "level=info msg=a\nlevel=info msg=a\nlevel=info msg=a\n");
    run(["--config", "c.json"], two.io);
    assert.deepEqual(two.errors, ["relay: 2 lines suppressed"]);
    const none = harness({ "c.json": config }, "level=info msg=a\nlevel=info msg=b\n");
    run(["--config", "c.json"], none.io);
    assert.deepEqual(none.errors, []);
    const off = harness({ "c.json": JSON.stringify({ destinations: [console1()], rules: [rule] }) }, "level=info msg=a\nlevel=info msg=a\n");
    run(["--config", "c.json"], off.io);
    assert.deepEqual(off.errors, []);
});

test("hidden: the documents and the sample show the setting", () => {
    const doc = readFileSync(new URL("../docs/config.md", import.meta.url), "utf8");
    assert.match(doc, /^\| `suppressFor` \|/m);
    assert.match(doc, /RELAY_SUPPRESS_FOR/);
    const sample = readFileSync(new URL("../relay.sample.json", import.meta.url), "utf8");
    assert.match(sample, /suppressFor/);
    assert.equal(loadConfig(sample).suppressFor, 0);
});
