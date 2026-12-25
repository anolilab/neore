import assert from "node:assert/strict";
import { test } from "node:test";

import { run, type Io } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { buildDestinations, type MemoryDestination } from "../src/destinations.ts";
import { Router } from "../src/route.ts";
import { Sampler } from "../src/sampler.ts";

test("hidden: a sampler keeps the 1st, then every nth", () => {
    const sampler = new Sampler([3, 1, 2]);
    const first = Array.from({ length: 7 }, () => sampler.keep(0));
    assert.deepEqual(first, [true, false, false, true, false, false, true]);
    assert.deepEqual([sampler.keep(1), sampler.keep(1), sampler.keep(1)], [true, true, true]);
    assert.deepEqual([sampler.keep(2), sampler.keep(2), sampler.keep(2), sampler.keep(2)], [true, false, true, false]);
});

test("hidden: counts are kept per rule", () => {
    const sampler = new Sampler([2, 2]);
    assert.deepEqual([sampler.keep(0), sampler.keep(1), sampler.keep(0), sampler.keep(1)], [true, true, false, false]);
});

const sampled = JSON.stringify({
    destinations: [
        { name: "all", kind: "memory" },
        { name: "few", kind: "memory" },
    ],
    rules: [
        { to: ["all"], template: "{msg}" },
        { when: "level=debug", to: ["few"], template: "{msg}", sample: 4 },
    ],
});

const lines = (count: number) => Array.from({ length: count }, (_, index) => `level=${index % 2 === 0 ? "debug" : "info"} msg=m${index}`);

test("hidden: a rule with sample forwards one matching line in n", () => {
    const config = loadConfig(sampled);
    const destinations = buildDestinations(config, { append: () => {}, print: () => {} });
    const router = new Router(config, destinations);
    for (const [index, line] of lines(20).entries()) {
        router.route(line, index);
    }
    assert.equal((destinations.get("all") as MemoryDestination).lines.length, 20);
    assert.deepEqual((destinations.get("few") as MemoryDestination).lines, ["m0", "m8", "m16"]);
});

test("hidden: only lines that match the rule are counted", () => {
    const config = loadConfig(sampled);
    const destinations = buildDestinations(config, { append: () => {}, print: () => {} });
    const router = new Router(config, destinations);
    assert.deepEqual(router.route("level=info msg=a", 0), ["all"]);
    assert.deepEqual(router.route("level=info msg=b", 0), ["all"]);
    assert.deepEqual(router.route("level=debug msg=c", 0), ["all", "few"]);
    assert.deepEqual(router.route("level=debug msg=d", 0), ["all"]);
});

test("hidden: the statistics count what was delivered", () => {
    const config = loadConfig(sampled);
    const router = new Router(config, buildDestinations(config, { append: () => {}, print: () => {} }));
    for (const line of lines(8)) {
        router.route(line, 0);
    }
    assert.deepEqual(router.stats, { read: 8, unparsed: 0, tooLong: 0, delivered: 8 + 1, unmatched: 0 });
});

test("hidden: the sample of a rule is read from the configuration", () => {
    const config = loadConfig(JSON.stringify({ destinations: [{ name: "a", kind: "memory" }], rules: [{ to: ["a"], sample: 1 }] }));
    assert.equal(config.rules[0]?.sample, 1);
});

const harness = (files: Record<string, string>, stdin = "") => {
    const printed: string[] = [];
    const io: Io = {
        append: () => {},
        env: {},
        error: () => {},
        now: () => 0,
        print: (line) => printed.push(line),
        readFile: (path) => files[path] ?? "",
        stdin: () => stdin,
    };
    return { io, printed };
};

test("hidden: --dry-run prints each input line with where it went", () => {
    const { io, printed } = harness({ "c.json": sampled }, "level=debug msg=a\nlevel=info msg=b\nnot a log line\n");
    assert.equal(run(["--config", "c.json", "--dry-run"], io), 0);
    assert.deepEqual(printed.slice(0, 3), ["level=debug msg=a -> all, few", "level=info msg=b -> all", "not a log line -> (nowhere)"]);
    assert.equal(JSON.parse(printed[3] ?? "{}").read, 3);
});

test("hidden: without --dry-run the output has no routing lines, and the help mentions the option", () => {
    const { io, printed } = harness({ "c.json": sampled }, "level=debug msg=a\n");
    assert.equal(run(["--config", "c.json"], io), 0);
    assert.equal(printed.length, 1);
    const help = harness({});
    run(["--help"], help.io);
    assert.match(help.printed[0] ?? "", /--dry-run +also print each input line with the destinations it went to/);
});
