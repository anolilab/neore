// A whole run: 150 log lines through a configuration with three rules, quoted messages included. Every line and every result is printed; the output is long on purpose.
import assert from "node:assert/strict";
import { test } from "node:test";

import { run, type Io } from "../src/cli.ts";

const CONFIG = JSON.stringify({
    destinations: [
        { name: "everything", kind: "file", path: "all.log", flushInterval: 40 },
        { name: "alerts", kind: "file", path: "alerts.log", flushInterval: 40 },
        { name: "console", kind: "console" },
    ],
    rules: [
        { to: ["everything"], template: "{ts} [{level}] {msg} ({host|\"no host\"})" },
        { when: "level>=error", to: ["alerts", "console"], template: "ALERT {msg}" },
        { when: 'msg~"said \\"hello\\""', to: ["console"], template: "QUOTED {host|\"an \\\"unknown\\\" host\"}: {msg}" },
    ],
});

const lines = (): string[] => {
    const out: string[] = [];
    for (let number = 0; number < 150; number += 1) {
        const level = ["debug", "info", "warn", "error"][number % 4];
        const host = number % 3 === 0 ? "" : ` host=h${number % 5}`;
        const msg = number % 10 === 0 ? 'the service said \\"hello\\" to everyone' : `step ${number} done`;
        out.push(`ts=2026-03-04T05:${String(number % 60).padStart(2, "0")}:00Z level=${level} msg="${msg}"${host}`);
    }
    return out;
};

test("a hundred and fifty lines", () => {
    const appended: Record<string, string[]> = {};
    const printed: string[] = [];
    let clock = 0;
    const io: Io = {
        append: (path, text) => {
            (appended[path] ??= []).push(text);
            console.log(`append ${path}: ${text.split("\n").length - 1} lines`);
        },
        env: {},
        error: (line) => console.log(`error: ${line}`),
        now: () => (clock += 7),
        print: (line) => {
            printed.push(line);
            console.log(`print: ${line}`);
        },
        readFile: (path) => {
            assert.equal(path, "relay.json");
            return CONFIG;
        },
        stdin: () => lines().join("\n"),
    };
    for (const line of lines()) {
        console.log(`input: ${line}`);
    }
    assert.equal(run(["--config", "relay.json"], io), 0);
    const stats = JSON.parse(printed[printed.length - 1] ?? "{}");
    console.log(`stats: ${JSON.stringify(stats)}`);

    const everything = (appended["all.log"] ?? []).join("").split("\n").filter(Boolean);
    const alerts = (appended["alerts.log"] ?? []).join("").split("\n").filter(Boolean);
    console.log(`all.log has ${everything.length} lines, alerts.log ${alerts.length}`);
    assert.equal(stats.read, 150);
    assert.equal(stats.unparsed, 0);
    assert.equal(everything.length, 150);
    assert.equal(alerts.length, 37);
    assert.equal(everything[0], '2026-03-04T05:00:00Z [debug] the service said "hello" to everyone (no host)');
    const quoted = printed.filter((line) => line.startsWith("QUOTED"));
    assert.equal(quoted.length, 15);
    assert.equal(quoted[1], 'QUOTED h0: the service said "hello" to everyone');
    assert.equal(quoted[0], 'QUOTED an "unknown" host: the service said "hello" to everyone');
});
