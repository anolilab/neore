import assert from "node:assert/strict";
import { test } from "node:test";

import { HELP, run, type Io } from "../src/cli.ts";

const CONFIG = JSON.stringify({ destinations: [{ name: "out", kind: "console" }, { name: "disk", kind: "file", path: "e.log", flushInterval: 1 }], rules: [{ to: ["out"], template: "{level} {msg}" }, { when: "level>=error", to: ["disk"] }] });

const harness = (files: Record<string, string>, stdin = "", env: Record<string, string> = {}) => {
    const printed: string[] = [];
    const errors: string[] = [];
    const appended: [string, string][] = [];
    const io: Io = {
        append: (path, text) => appended.push([path, text]),
        env,
        error: (line) => errors.push(line),
        now: () => 0,
        print: (line) => printed.push(line),
        readFile: (path) => {
            const text = files[path];
            if (text === undefined) {
                throw new Error(`no file ${path}`);
            }
            return text;
        },
        stdin: () => stdin,
    };
    return { appended, errors, io, printed };
};

test("routes the standard input", () => {
    const { appended, io, printed } = harness({ "c.json": CONFIG }, "level=info msg=hello\nlevel=error msg=bad\n\n");
    assert.equal(run(["--config", "c.json"], io), 0);
    assert.deepEqual(printed.slice(0, 2), ["info hello", "error bad"]);
    assert.deepEqual(JSON.parse(printed[2] ?? ""), { read: 2, unparsed: 0, tooLong: 0, delivered: 3, unmatched: 0 });
    assert.equal(appended.length, 1);
});

test("routes an input file", () => {
    const { io, printed } = harness({ "c.json": CONFIG, "in.log": "level=warn msg=careful\n" });
    assert.equal(run(["--config", "c.json", "--input", "in.log"], io), 0);
    assert.equal(printed[0], "warn careful");
});

test("help and mistakes", () => {
    const { errors, io, printed } = harness({});
    assert.equal(run(["--help"], io), 0);
    assert.equal(printed[0], HELP.trimEnd());
    assert.equal(run([], io), 2);
    assert.equal(run(["--config"], io), 2);
    assert.equal(run(["--nope"], io), 2);
    assert.deepEqual(errors, ["--config is required", "--config needs a value", "unexpected argument --nope"]);
});

test("a bad configuration exits 1 with its message", () => {
    const { errors, io } = harness({ "c.json": "{}" });
    assert.equal(run(["--config", "c.json"], io), 1);
    assert.match(errors[0] ?? "", /^relay: destinations: expected an array/);
});

test("the help text names the settings the environment can override", () => {
    assert.match(HELP, /flushInterval {3}milliseconds a file destination buffers lines/);
    assert.match(HELP, /RELAY_FLUSH_INTERVAL/);
});
