/**
 * The parsing and comparison behind the host binary's budgets (`scripts/host-budgets.mjs`, run by CI against a built
 * `neore-host`), on text and numbers made up here: no host is spawned and no clock is read. The real numbers come from
 * the CI jobs that build the binary.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
    compare,
    formatReport,
    hasRuntimeBudget,
    measureForBudgets,
    median,
    parseBudgets,
    parseProcStatusRss,
    parsePsRss,
    parseWorkingSet,
    residentBytes,
} from "../scripts/host-budgets.mjs";

const UNKNOWN_METRIC = /unknown metric sizeByte/u;
const POSITIVE_NUMBER = /positive number/u;
const NEEDS_TARGETS = /targets/u;
const NO_VALUES = /no values/u;
const NO_VMRSS = /VmRSS/u;
const BAD_PS = /unexpected ps output/u;
const BAD_WORKING_SET = /unexpected working-set output/u;
const NOT_A_PID = /not a process id/u;
const TIMED_OUT = /ETIMEDOUT/u;
const NO_METHOD = /no way to read resident memory/u;

const budgetsFile = (targets: unknown): string => JSON.stringify({ targets });

describe("parseBudgets", () => {
    it("keeps the budget of each metric and ignores the measured value and the comments beside it", () => {
        const text = budgetsFile({
            "x86_64-unknown-linux-musl": {
                idleRssBytes: { budget: 20_000_000, comment: "2x", measured: 10_000_000 },
                initializeMs: { budget: 50, measured: 20 },
                note: "linux",
                sizeBytes: { budget: 12_000_000, measured: 9_600_000 },
            },
        });

        expect(parseBudgets(text)).toEqual({ "x86_64-unknown-linux-musl": { idleRssBytes: 20_000_000, initializeMs: 50, sizeBytes: 12_000_000 } });
    });

    it("leaves out a metric with no budget, and a target with none at all, so both are report only", () => {
        const text = budgetsFile({
            "aarch64-apple-darwin": { note: "not measured yet", sizeBytes: { comment: "no budget yet" } },
            "x86_64-pc-windows-msvc": { note: "not measured yet" },
        });

        expect(parseBudgets(text)).toEqual({ "aarch64-apple-darwin": {}, "x86_64-pc-windows-msvc": {} });
    });

    it("refuses a metric name it does not know, so a typo cannot turn a budget into report only", () => {
        expect(() => parseBudgets(budgetsFile({ "x86_64-unknown-linux-musl": { sizeByte: { budget: 1 } } }))).toThrow(UNKNOWN_METRIC);
    });

    it("refuses a budget that is not a positive number", () => {
        for (const budget of [0, -1, "12", null, NaN]) {
            expect(() => parseBudgets(budgetsFile({ t: { sizeBytes: { budget } } }))).toThrow(POSITIVE_NUMBER);
        }
    });

    it("refuses a file with no targets", () => {
        expect(() => parseBudgets("{}")).toThrow(NEEDS_TARGETS);
        expect(() => parseBudgets("[]")).toThrow(NEEDS_TARGETS);
    });
});

describe("compare", () => {
    it("passes a value at or under its budget and fails one over it", () => {
        const results = compare({ idleRssBytes: 10, initializeMs: 8, sizeBytes: 100 }, { idleRssBytes: 20, initializeMs: 7, sizeBytes: 100 });

        expect(results.map(({ metric, status }) => [metric, status])).toEqual([
            ["sizeBytes", "ok"],
            ["initializeMs", "over"],
            ["idleRssBytes", "ok"],
        ]);
    });

    it("only reports a metric that has no budget, never passing or failing it", () => {
        const results = compare({ initializeMs: 1e9, sizeBytes: 1e12 }, { initializeMs: 5 });

        expect(results.find(({ metric }) => metric === "sizeBytes")).toMatchObject({ budget: undefined, status: "report" });
        expect(results.find(({ metric }) => metric === "initializeMs")).toMatchObject({ status: "over" });
    });

    it("reports everything when the target has no budgets at all", () => {
        expect(compare({ sizeBytes: 5 }).map(({ status }) => status)).toEqual(["report"]);
    });

    it("leaves out a metric that was not measured (a size-only run), even when it has a budget", () => {
        expect(compare({ sizeBytes: 5 }, { idleRssBytes: 1, initializeMs: 1, sizeBytes: 9 }).map(({ metric }) => metric)).toEqual(["sizeBytes"]);
    });
});

describe("formatReport", () => {
    it("prints all three numbers with their verdicts", () => {
        const text = formatReport(
            "t",
            compare({ idleRssBytes: 5_226_496, initializeMs: 3.74, sizeBytes: 9_000_000 }, { initializeMs: 3, sizeBytes: 12_000_000 }),
        );

        expect(text.split("\n")).toEqual([
            "t sizeBytes: 9000000 bytes (budget 12000000 bytes, ok)",
            "t initializeMs: 3.7 ms (budget 3.0 ms, OVER BUDGET)",
            "t idleRssBytes: 5226496 bytes (no budget, report only)",
        ]);
    });
});

describe("median", () => {
    it("takes the middle of an odd count and the mean of the middle two of an even one, whatever the order", () => {
        expect(median([9, 1, 5])).toBe(5);
        expect(median([4, 1, 3, 2])).toBe(2.5);
        expect(median([7])).toBe(7);
    });

    it("is not moved by one slow outlier", () => {
        expect(median([3.1, 3.2, 3.3, 3.2, 480])).toBeCloseTo(3.2, 5);
    });

    it("refuses an empty list", () => {
        expect(() => median([])).toThrow(NO_VALUES);
    });
});

describe("resident memory parsing", () => {
    it("reads VmRSS from a Linux process status in bytes, not the peak or the swap lines", () => {
        const status = ["Name:\tneore-host", "VmPeak:\t  99999 kB", "VmHWM:\t  88888 kB", "VmRSS:\t   5104 kB", "VmSwap:\t      0 kB", ""].join("\n");

        expect(parseProcStatusRss(status)).toBe(5104 * 1024);
        expect(() => parseProcStatusRss("Name:\tx\n")).toThrow(NO_VMRSS);
    });

    it("reads the kilobytes `ps -o rss=` prints (padded, with a newline) on macOS", () => {
        expect(parsePsRss("  5104\n")).toBe(5104 * 1024);
        expect(() => parsePsRss("")).toThrow(BAD_PS);
        expect(() => parsePsRss("5104 7")).toThrow(BAD_PS);
    });

    it("reads the bytes PowerShell prints for WorkingSet64, with Windows line ends", () => {
        expect(parseWorkingSet("7340032\r\n")).toBe(7_340_032);
        expect(() => parseWorkingSet("Get-Process : Cannot find a process")).toThrow(BAD_WORKING_SET);
    });

    it("refuses a process id that is not a positive integer before anything runs", () => {
        for (const pid of [0, -4, 1.5, NaN]) {
            expect(() => residentBytes(pid, "win32")).toThrow(NOT_A_PID);
        }
    });

    // A stand-in on PATH plays a PowerShell that never answers; Windows would find its own first.
    it.skipIf(process.platform === "win32")("gives up on a PowerShell that never answers", () => {
        const folder = mkdtempSync(path.join(tmpdir(), "host-budgets-"));
        const program = path.join(folder, "powershell.exe");

        writeFileSync(program, "#!/bin/sh\nexec sleep 60\n");
        chmodSync(program, 0o755);
        vi.stubEnv("PATH", `${folder}${path.delimiter}${process.env.PATH ?? ""}`);

        try {
            expect(() => residentBytes(1, "win32", 100)).toThrow(TIMED_OUT);
        } finally {
            vi.unstubAllEnvs();
            rmSync(folder, { force: true, recursive: true });
        }
    });

    it("has no method for a platform it does not know", () => {
        expect(() => residentBytes(1, "freebsd")).toThrow(NO_METHOD);
    });
});

describe("hasRuntimeBudget", () => {
    it("is true only when a number that needs the binary started has a budget", () => {
        expect(hasRuntimeBudget({ initializeMs: 6 })).toBe(true);
        expect(hasRuntimeBudget({ idleRssBytes: 1 })).toBe(true);
        expect(hasRuntimeBudget({ sizeBytes: 1 })).toBe(false);
        expect(hasRuntimeBudget({})).toBe(false);
        expect(hasRuntimeBudget()).toBe(false);
    });
});

describe("measureForBudgets", () => {
    const folders: string[] = [];

    afterEach(() => {
        for (const folder of folders) {
            rmSync(folder, { force: true, recursive: true });
        }

        folders.length = 0;
    });

    /** A file that is not a program: starting it fails at once on every platform, so no clock and no agent is involved. */
    const notAProgram = (): string => {
        const folder = mkdtempSync(path.join(tmpdir(), "neore-budget-"));

        folders.push(folder);

        const file = path.join(folder, "neore-host");

        writeFileSync(file, "not a program", { mode: 0o644 });

        return file;
    };

    it("fails when it cannot start the binary and the target has a time or memory budget", async () => {
        await expect(measureForBudgets(notAProgram(), { runs: 1 }, { initializeMs: 6, sizeBytes: 9 }, vi.fn())).rejects.toMatchObject({ code: "EACCES" });
    });

    it("prints the failure and measures the size alone when the target has no time or memory budget", async () => {
        const warn = vi.fn();
        const measured = await measureForBudgets(notAProgram(), { runs: 1 }, { sizeBytes: 9 }, warn);

        expect(Object.keys(measured)).toEqual(["sizeBytes"]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain("reported only");
    });

    it("never starts the binary when asked for the size alone", async () => {
        const warn = vi.fn();
        const measured = await measureForBudgets(notAProgram(), { sizeOnly: true }, { initializeMs: 6 }, warn);

        expect(Object.keys(measured)).toEqual(["sizeBytes"]);
        expect(warn).not.toHaveBeenCalled();
    });

    it("still fails on a binary that is not there, whatever the budgets", async () => {
        const missing = path.join(tmpdir(), "neore-budget-missing", "neore-host");

        await expect(measureForBudgets(missing, { sizeOnly: true }, {}, vi.fn())).rejects.toMatchObject({ code: "ENOENT" });
    });
});
