import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { costOfRun, recoverFromProxyLog, workdirPrefix } from "./proxy-log";

const at = (ms: number): string => new Date(ms).toISOString();
const line = (tag: string, ms: number, costUsd: number): string => JSON.stringify({ costUsd, t: at(ms), tag });
const START = Date.parse("2026-12-24T10:00:00Z");

describe("the cost of a run, from the proxy's log", () => {
    const task = "c-go-02-size-suffix-case";
    const workdirName = `${workdirPrefix(task)}AbC123`;
    const tag = `claude__${workdirName}`;
    const run = (from: number, to: number, name = workdirName) => {
        return { from, to, workdirName: name };
    };

    it("adds the lines of the run's own working copy inside its time", () => {
        const log = [line(tag, START + 1000, 0.25), line(tag, START + 60_000, 0.5), line(`claude__${workdirPrefix("c-go-01-store-get-ok")}Zz`, START + 2000, 9)].join("\n");

        expect(costOfRun(log, run(START, START + 61_000))).toBeCloseTo(0.75, 10);
    });

    it("does not take the lines of another run of the same task, which has a working copy of its own", () => {
        const other = `claude__${workdirPrefix(task)}ZzZzZz`;

        expect(costOfRun([line(tag, START + 10, 0.1), line(other, START + 20, 5)].join("\n"), run(START, START + 1000))).toBeCloseTo(0.1, 10);
    });

    it("leaves out a line of an earlier or a later run of the same task", () => {
        const log = [line(tag, START - 600_000, 1), line(tag, START + 5000, 0.1), line(tag, START + 900_000, 2)].join("\n");

        expect(costOfRun(log, run(START, START + 30_000))).toBeCloseTo(0.1, 10);
    });

    it("is undefined, not zero, when the log has no line for the run: a cost gap", () => {
        expect(costOfRun(line("claude__neore-eval-other-AbC", START, 1), run(START, START + 1000))).toBeUndefined();
        expect(costOfRun("", run(START, START + 1000))).toBeUndefined();
    });

    it("skips lines that are not JSON, and a line that names no cost", () => {
        const log = ["not json", JSON.stringify({ t: at(START), tag }), line(tag, START, 0.2)].join("\n");

        expect(costOfRun(log, run(START, START + 1000))).toBeCloseTo(0.2, 10);
    });

    it("keeps the first 24 characters of a long task id, as the working copy's name does", () => {
        expect(workdirPrefix("c-ts-03-rename-flush-interval")).toBe("neore-eval-c-ts-03-rename-flush-int-");
    });
});

describe("recoverFromProxyLog", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "neore-proxy-log-test-"));

    afterAll(() => rmSync(folder, { force: true, recursive: true }));

    it("reads the file at the moment of the call, and says undefined for a missing one", () => {
        const file = path.join(folder, "proxy.jsonl");
        const recover = recoverFromProxyLog(file);
        const name = `${workdirPrefix("c-py-01-retry-v2")}X`;
        const run = { arm: "claude-code", from: START, taskId: "c-py-01-retry-v2", to: START + 1000, workdirName: name };

        expect(recover(run)).toBeUndefined();
        writeFileSync(file, `${line(`claude__${name}`, START + 10, 0.4)}\n`);
        expect(recover(run)).toBeCloseTo(0.4, 10);
    });
});
