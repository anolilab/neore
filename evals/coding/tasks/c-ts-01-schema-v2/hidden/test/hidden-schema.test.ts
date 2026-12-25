import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigError, loadConfig } from "../src/config.ts";
import { destinationSchema } from "../src/destinations.ts";
import { ruleSchema } from "../src/rules.ts";

const base = { destinations: [{ name: "all", kind: "memory" }], rules: [{ to: ["all"] }] };

test("hidden: defaults are filled in", () => {
    const config = loadConfig(JSON.stringify(base));
    assert.equal(config.maxLineLength, 4096);
    assert.equal(config.flushInterval, 1000);
    assert.equal(config.rules[0]?.when, "");
    assert.equal(config.destinations[0]?.path, undefined);
    assert.equal(config.rules[0]?.template, undefined);
});

test("hidden: a default is used when the value is explicitly missing, not when it is wrong", () => {
    assert.equal(loadConfig(JSON.stringify({ ...base, maxLineLength: 80 })).maxLineLength, 80);
    assert.throws(() => loadConfig(JSON.stringify({ ...base, maxLineLength: "wide" })), (error: unknown) => error instanceof ConfigError && error.message === "maxLineLength: expected a number");
});

test("hidden: every problem is reported, with its path, in order", () => {
    const input = { destinations: [{ name: "a", kind: "tape", colour: "red" }, { kind: "file" }], rules: [{ to: "all" }], extra: 1 };
    assert.throws(
        () => loadConfig(JSON.stringify(input)),
        (error: unknown) =>
            error instanceof ConfigError &&
            error.message ===
                "destinations[0].kind: expected one of console, file, memory; destinations[0].colour: unknown key; destinations[1].name: expected a string; rules[0].to: expected an array; extra: unknown key",
    );
});

test("hidden: a ConfigError is what callers see, and it is an Error", () => {
    try {
        loadConfig("{}");
        assert.fail("must throw");
    } catch (error) {
        assert.ok(error instanceof ConfigError);
        assert.ok(error instanceof Error);
        assert.equal(error.name, "ConfigError");
        assert.equal(error.message, "destinations: expected an array; rules: expected an array");
    }
});

test("hidden: the exported schemas still describe one destination and one rule", () => {
    assert.equal(destinationSchema.kind, "object");
    assert.equal(ruleSchema.kind, "object");
});

test("hidden: the route from file to destinations still works", () => {
    const config = loadConfig(JSON.stringify({ destinations: [{ name: "d", kind: "file", path: "x.log", flushInterval: 5 }], rules: [{ when: "level=info", to: ["d"], template: "{msg}" }] }));
    assert.equal(config.destinations[0]?.flushInterval, 5);
    assert.equal(config.rules[0]?.template, "{msg}");
});

test("hidden: a rule that names an unknown destination is refused after the schema passes", () => {
    assert.throws(() => loadConfig(JSON.stringify({ destinations: [], rules: [{ to: ["nobody"] }] })), /destination "nobody", which is not defined/);
});
