import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigError, envNameOf, loadConfig } from "../src/config.ts";

const minimal = JSON.stringify({ destinations: [{ name: "all", kind: "memory" }], rules: [{ to: ["all"] }] });

test("defaults", () => {
    const config = loadConfig(minimal);
    assert.equal(config.maxLineLength, 4096);
    assert.equal(config.flushInterval, 1000);
    assert.equal(config.rules[0]?.when, "");
});

test("a full configuration", () => {
    const config = loadConfig(
        JSON.stringify({
            destinations: [
                { name: "errors", kind: "file", path: "e.log", flushInterval: 250 },
                { name: "out", kind: "console" },
            ],
            rules: [{ when: "level>=error", to: ["errors", "out"], template: "{msg}" }],
            maxLineLength: 100,
            flushInterval: 2000,
        }),
    );
    assert.equal(config.destinations[0]?.flushInterval, 250);
    assert.equal(config.rules[0]?.template, "{msg}");
    assert.equal(config.flushInterval, 2000);
});

test("problems are reported together", () => {
    assert.throws(
        () => loadConfig(JSON.stringify({ destinations: [{ name: 1, kind: "tape" }], rules: "none", extra: true })),
        (error: unknown) => error instanceof ConfigError && /destinations\[0\]\.name: expected a string/.test(error.message) && /destinations\[0\]\.kind: expected one of console, file, memory/.test(error.message) && /rules: expected an array/.test(error.message) && /extra: unknown key/.test(error.message),
    );
});

test("not JSON", () => {
    assert.throws(() => loadConfig("{oops"), /not JSON/);
});

test("a rule must send to a defined destination", () => {
    assert.throws(() => loadConfig(JSON.stringify({ destinations: [], rules: [{ to: ["ghost"] }] })), /destination "ghost", which is not defined/);
});

test("environment overrides", () => {
    assert.equal(envNameOf("maxLineLength"), "RELAY_MAX_LINE_LENGTH");
    const config = loadConfig(minimal, { RELAY_MAX_LINE_LENGTH: "80", RELAY_FLUSH_INTERVAL: "50" });
    assert.equal(config.maxLineLength, 80);
    assert.equal(config.flushInterval, 50);
    assert.throws(() => loadConfig(minimal, { RELAY_MAX_LINE_LENGTH: "wide" }), /RELAY_MAX_LINE_LENGTH must be a positive number/);
});
