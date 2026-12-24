import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { ConfigError, envNameOf, loadConfig } from "../src/config.ts";
import { buildDestinations, FileDestination } from "../src/destinations.ts";
import { HELP } from "../src/cli.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const base = { destinations: [{ name: "d", kind: "file", path: "x.log" }], rules: [{ to: ["d"] }] };

test("hidden: the new key is accepted at both levels, with its default", () => {
    const config = loadConfig(JSON.stringify({ ...base, flushEveryMs: 250, destinations: [{ name: "d", kind: "file", path: "x.log", flushEveryMs: 10 }] }));
    assert.equal(config.flushEveryMs, 250);
    assert.equal(config.destinations[0]?.flushEveryMs, 10);
    assert.equal(loadConfig(JSON.stringify(base)).flushEveryMs, 1000);
});

test("hidden: the old key says where it went", () => {
    assert.throws(
        () => loadConfig(JSON.stringify({ ...base, flushInterval: 5 })),
        (error: unknown) => error instanceof ConfigError && error.message === "flushInterval: unknown key (renamed to flushEveryMs)",
    );
    assert.throws(
        () => loadConfig(JSON.stringify({ destinations: [{ name: "d", kind: "file", path: "x.log", flushInterval: 5 }], rules: [] })),
        (error: unknown) => error instanceof ConfigError && error.message === "destinations[0].flushInterval: unknown key (renamed to flushEveryMs)",
    );
    assert.throws(() => loadConfig(JSON.stringify({ ...base, flushing: 5 })), (error: unknown) => error instanceof ConfigError && error.message === "flushing: unknown key");
});

test("hidden: the environment variable has the new name only", () => {
    assert.equal(envNameOf("flushEveryMs"), "RELAY_FLUSH_EVERY_MS");
    assert.equal(loadConfig(JSON.stringify(base), { RELAY_FLUSH_EVERY_MS: "75" }).flushEveryMs, 75);
    assert.equal(loadConfig(JSON.stringify(base), { RELAY_FLUSH_INTERVAL: "75" }).flushEveryMs, 1000);
    assert.throws(() => loadConfig(JSON.stringify(base), { RELAY_FLUSH_EVERY_MS: "soon" }), /RELAY_FLUSH_EVERY_MS must be a positive number/);
});

test("hidden: a file destination flushes by the new setting", () => {
    const appended: string[] = [];
    const config = loadConfig(JSON.stringify({ destinations: [{ name: "d", kind: "file", path: "x.log", flushEveryMs: 20 }], rules: [], flushEveryMs: 500 }));
    const destination = buildDestinations(config, { append: (_path, text) => appended.push(text), print: () => {} }).get("d");
    assert.ok(destination instanceof FileDestination);
    destination.write("one", 0);
    destination.write("two", 19);
    assert.deepEqual(appended, []);
    destination.write("three", 20);
    assert.deepEqual(appended, ["one\ntwo\nthree\n"]);
});

test("hidden: the top-level value is the default of a destination without its own", () => {
    const appended: string[] = [];
    const config = loadConfig(JSON.stringify({ ...base, flushEveryMs: 30 }));
    const destination = buildDestinations(config, { append: (_path, text) => appended.push(text), print: () => {} }).get("d");
    destination?.write("a", 0);
    destination?.write("b", 29);
    assert.equal(appended.length, 0);
    destination?.write("c", 30);
    assert.equal(appended.length, 1);
});

test("hidden: the help text names the new setting and its variable", () => {
    assert.match(HELP, /flushEveryMs +milliseconds a file destination buffers lines/);
    assert.match(HELP, /RELAY_FLUSH_EVERY_MS/);
    assert.doesNotMatch(HELP, /flushInterval|FLUSH_INTERVAL/);
});

test("hidden: the documentation, the sample and the code comments follow", () => {
    const docs = read("docs/config.md");
    assert.doesNotMatch(docs, /flushInterval|FLUSH_INTERVAL/);
    assert.match(docs, /`flushEveryMs`/);
    assert.match(docs, /`RELAY_FLUSH_EVERY_MS`/);
    const sample = read("relay.sample.json");
    assert.doesNotMatch(sample, /flushInterval/);
    assert.match(sample, /"flushEveryMs": 500/);
    const config = loadConfig(sample);
    assert.equal(config.flushEveryMs, 1000);
    assert.equal(config.destinations.find((entry) => entry.name === "errors")?.flushEveryMs, 500);
    for (const file of ["src/config.ts", "src/destinations.ts", "src/cli.ts", "README.md"]) {
        assert.doesNotMatch(read(file), /FLUSH_INTERVAL/, file);
    }
});
