// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { SlowTime, UsageSpan } from "./history";
import type { ProcessUsage } from "./spent";
import { identity } from "./spent";
import type { NowContext } from "./view";
import { nowView, pastView } from "./view";
import type { Compared, Reading } from "./watcher";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GIB = 1024 * 1024;
/** A quarter past two in the afternoon, wherever this runs. */
const NOW = new Date(2026, 10, 5, 14, 15).getTime();

const row = (pid: number, more: Partial<ProcessUsage> = {}): ProcessUsage => {
    return { cpu: 0, group: 0, hasEnded: false, memoryKb: GIB, name: "node", pid, ppid: 1, reaped: 0, servesEveryone: false, started: 5_000_000, ...more };
};

const reading = (at: number, rows: ProcessUsage[]): Reading => {
    return {
        at,
        commandsEnded: new Map(),
        computer: { cpu: { busy: 0, total: 0 }, memory: undefined },
        everyMs: 2000,
        owned: { app: rows.filter(({ pid }) => pid < 100), sessions: new Map([["chat", { isLeft: false, rows: rows.filter(({ pid }) => pid >= 100) }]]) },
        table: new Map(rows.map((one) => [identity(one), one])),
    };
};

const span = (from: number, to: number, more: Partial<UsageSpan> = {}): UsageSpan => {
    return { app: { cpu: 0, memoryKb: 0 }, cpu: 0.2, from, memoryKb: 4 * GIB, sessions: [], to, ...more };
};

describe(nowView, () => {
    const context: NowContext = {
        agents: new Map([["chat", { agentName: "Claude Code", busy: true }]]),
        boot: NOW - HOUR,
        cores: 4,
        platform: "darwin",
        short: ["memory"],
        totalMemoryKb: 16 * GIB,
    };
    const compared = (before: ProcessUsage[], after: ProcessUsage[], more: Partial<UsageSpan> = {}): Compared => {
        return { before: reading(NOW - 2000, before), reading: reading(NOW, after), span: span(NOW - 2000, NOW, more) };
    };

    it("gives each program its share of the whole computer, its start and what it reads and writes a second", () => {
        const view = nowView(
            compared(
                [row(10), row(100, { cpu: 5, diskRead: 0, diskWritten: 0 })],
                [row(10), row(100, { cpu: 9, diskRead: 4096, diskWritten: 0 }), row(101, { cpu: 1, diskRead: 9999, diskWritten: 9999, ppid: 100 })],
                { sessions: [{ cpu: 0.6, id: "chat", isLeft: false, memoryKb: 2 * GIB }] },
            ),
            context,
        );

        expect(view).toMatchObject({ computer: { cpu: 0.2, totalMemoryKb: 16 * GIB }, short: ["memory"] });
        expect(view.app.programs).toHaveLength(1);
        expect(view.sessions).toStrictEqual([
            {
                agentName: "Claude Code",
                cpu: 0.6,
                id: "chat",
                isBusy: true,
                isLeft: false,
                memoryKb: 2 * GIB,
                programs: [
                    { cpu: 0.5, memoryKb: GIB, name: "node", pid: 100, ppid: 1, readRate: 2048, startedAt: 5000, writeRate: 0 },
                    // Not there before: what it read of the disk so far is no rate.
                    { cpu: 0.125, memoryKb: GIB, name: "node", pid: 101, ppid: 100, startedAt: 5000 },
                ],
            },
        ]);
    });

    it("leaves the root of a Linux scope what is its own, and counts its start from the boot", () => {
        const before = [row(100, { cpu: 10, memoryKb: 3 * GIB, started: 100 }), row(101, { started: 100, within: 100 })];
        const after = [row(100, { cpu: 14, memoryKb: 3 * GIB, started: 100 }), row(101, { cpu: 3, memoryKb: 2 * GIB, started: 100, within: 100 })];
        const view = nowView(compared(before, after, { sessions: [{ cpu: 0.5, id: "chat", isLeft: false, memoryKb: 3 * GIB }] }), {
            ...context,
            platform: "linux",
        });

        expect(view.sessions[0]?.programs).toMatchObject([
            { cpu: 0.125, memoryKb: GIB, pid: 100, startedAt: NOW - HOUR + 1000 },
            { cpu: 0.375, memoryKb: 2 * GIB, pid: 101 },
        ]);
    });

    it("leaves out a program that has ended and waits for its parent to ask", () => {
        const view = nowView(
            compared([row(100)], [row(100), row(101, { hasEnded: true, ppid: 100 })], { sessions: [{ cpu: 0, id: "chat", isLeft: false, memoryKb: GIB }] }),
            context,
        );

        expect(view.sessions[0]?.programs.map(({ pid }) => pid)).toStrictEqual([100]);
    });

    it("names no agent for what an ended chat left", () => {
        const [left] = nowView(compared([], [], { sessions: [{ cpu: 0, id: "chat", isLeft: true, memoryKb: GIB }] }), context).sessions;

        expect(left).toMatchObject({ isBusy: false, isLeft: true });
        expect(left).not.toHaveProperty("agentName");
    });
});

describe(pastView, () => {
    const options = { isKept: true, now: NOW, totalMemoryKb: 16 * GIB };
    const slow: SlowTime = {
        from: NOW - 20 * MINUTE,
        kind: "memory",
        to: NOW - 10 * MINUTE,
        worst: { ...span(NOW - 20 * MINUTE, NOW - 19 * MINUTE), programs: [] },
    };

    it("draws an hour in bars of three minutes, with the higher of the two, the slow ones marked and gaps left open", () => {
        const spans = [span(NOW - 30 * MINUTE, NOW - 28 * MINUTE, { cpu: 0.9 }), span(NOW - 20 * MINUTE, NOW - 10 * MINUTE, { memoryKb: 15.2 * GIB })];
        const { bars } = pastView({ slow: [slow], spans }, { ...options, period: "hour" });

        expect(bars).toHaveLength(20);
        expect(bars[10]).toStrictEqual({ from: NOW - 30 * MINUTE, to: NOW - 27 * MINUTE, used: 0.9 });
        expect(bars[11]).toStrictEqual({ from: NOW - 27 * MINUTE, to: NOW - 24 * MINUTE });
        expect(bars[14]).toMatchObject({ slow: "memory", used: 0.95 });
        expect(bars.filter((bar) => bar.slow === "memory")).toHaveLength(4);
    });

    it("draws today by the half hour from the first measurement, at least four hours", () => {
        const day = (first: number): number[] => {
            const { bars } = pastView({ slow: [], spans: [span(first, first + MINUTE)] }, { ...options, period: "day" });

            return [new Date(bars[0]?.from ?? 0).getHours(), bars.length];
        };

        // From eight in the morning to a quarter past two, and from ten.
        expect(day(new Date(2026, 10, 5, 8, 10).getTime())).toStrictEqual([8, 13]);
        expect(day(NOW - 5 * MINUTE)).toStrictEqual([10, 9]);
    });

    it("draws the week by the day and leaves out what was slow before it", () => {
        const old = { ...slow, from: NOW - 8 * 24 * HOUR, to: NOW - 8 * 24 * HOUR + MINUTE };
        const view = pastView({ slow: [old, slow], spans: [] }, { ...options, period: "week" });

        expect(view.bars).toHaveLength(7);
        expect(view.bars.every(({ used }) => used === undefined)).toBe(true);
        expect(view.bars.at(-1)).toMatchObject({ slow: "memory", to: NOW });
        expect(view.slow).toStrictEqual([{ ...slow, areOthersMore: true }]);
    });
});
