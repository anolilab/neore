import type { UsageNow, UsagePast, UsageProgram } from "@neore/client-runtime/device-usage";
import { causeOfNow, groupPrograms } from "@neore/client-runtime/device-usage";
import { describe, expect, it } from "vitest";

import { formatLasting, formatMemory, formatRate, formatShare } from "./format";
import { programLabel, programTree } from "./programs";
import { usageReport } from "./report";
import { memorySegments } from "./segments";

const GIB = 1024 * 1024;
const NOW = Date.UTC(2026, 10, 5, 12);

const program = (pid: number, ppid: number, name: string, more: Partial<UsageProgram> = {}): UsageProgram => {
    return { cpu: 0.01, memoryKb: 1024, name, pid, ppid, startedAt: NOW - 1000, ...more };
};

describe("the figures in words", () => {
    it.each([
        [0, "0%"],
        [0.0004, "0%"],
        [0.0049, "0.4%"],
        [0.026, "2.6%"],
        [0.03, "3%"],
        [0.289, "28%"],
        [0.999, "99%"],
        [1, "100%"],
    ])("cuts a share of %d and never rounds it up", (share, words) => {
        expect(formatShare(share, "en")).toBe(words);
    });

    it.each([
        [0, "0 MB"],
        [80 * 1024, "80 MB"],
        [0.6 * GIB, "0.6 GB"],
        [5.2 * GIB, "5.2 GB"],
        [128 * GIB, "128 GB"],
    ])("writes %d KB as the system's monitor does", (kb, words) => {
        expect(formatMemory(kb, "en")).toBe(words);
    });

    it.each([
        [0, "0 kB/s"],
        [600, "0 kB/s"],
        [2048, "2 kB/s"],
        [3.5 * 1024 * 1024, "3.5 MB/s"],
    ])("writes %d bytes a second", (bytes, words) => {
        expect(formatRate(bytes, "en")).toBe(words);
    });

    it.each([
        [-1, "0 min"],
        [59 * 60_000, "59 min"],
        [90 * 60_000, "1 hr"],
        [50 * 60 * 60_000, "2 days"],
    ])("writes how long %d ms are", (ms, words) => {
        expect(formatLasting(ms, "en")).toBe(words);
    });
});

describe("the programs of a chat", () => {
    it("puts those of one name together, the largest first", () => {
        const programs = [
            program(1, 0, "claude", { memoryKb: 3000 }),
            program(2, 1, "node", { cpu: 0.1, memoryKb: 2000, startedAt: 5 }),
            program(3, 1, "node", { cpu: 0.2, memoryKb: 2000, startedAt: 9 }),
        ];

        expect(groupPrograms(programs, "memoryKb")).toMatchObject([
            { count: 2, memoryKb: 4000, name: "node", startedAt: 5 },
            { count: 1, name: "claude" },
        ]);
    });

    it("puts each under what started it, each once, also in a list with a loop", () => {
        const programs = [program(3, 2, "c"), program(1, 0, "a"), program(2, 1, "b"), program(8, 9, "x"), program(9, 8, "y")];

        expect(programTree(programs).map(({ depth, program: { name } }) => `${String(depth)}${name}`)).toStrictEqual(["0a", "1b", "2c", "0x", "1y"]);
    });

    it("says what a program is for only where its name tells", () => {
        expect(["chrome-headless-shell", "zsh", "pwsh"].every((name) => programLabel(name) !== undefined)).toBe(true);
        expect(["node", "Google Chrome", "fresh", "bashful"].every((name) => programLabel(name) === undefined)).toBe(true);
    });
});

describe(memorySegments, () => {
    const share = (id: string, gib: number, isLeft = false) => {
        return { cpu: 0, id, isLeft, memoryKb: gib * GIB };
    };

    it("adds up to the whole computer", () => {
        const used = { app: { cpu: 0, memoryKb: GIB }, cpu: 0, memoryKb: 10 * GIB, sessions: [share("small", 1), share("big", 2), share("old", 1, true)] };
        const { free, neore, others, segments } = memorySegments(used, 16 * GIB);

        expect([neore, others, free].map((kb) => kb / GIB)).toStrictEqual([5, 5, 6]);
        expect(segments.map(({ key }) => key)).toStrictEqual(["big", "small", "left", "app", "others", "free"]);
    });

    it("never shows less than nothing for other apps", () => {
        const used = { app: { cpu: 0, memoryKb: 9 * GIB }, cpu: 0, memoryKb: 8 * GIB, sessions: [] };

        expect(memorySegments(used, 16 * GIB)).toMatchObject({ others: 0 });
    });
});

describe(causeOfNow, () => {
    const chat = (id: string, cpu: number, gib: number) => {
        return { cpu, id, isBusy: false, isLeft: false, memoryKb: gib * GIB, programs: [] };
    };
    const now = (sessions: UsageNow["sessions"]): UsageNow => {
        return {
            app: { cpu: 0, memoryKb: 0, programs: [] },
            at: NOW,
            computer: { cpu: 0.95, memoryKb: 15 * GIB, totalMemoryKb: 16 * GIB },
            kind: "now",
            sessions,
            short: [],
        };
    };

    it("names the chat with the most of what runs short, and nobody below a tenth of the computer", () => {
        const sessions = [chat("busy", 0.6, 1), chat("large", 0, 9)];

        expect(causeOfNow(now(sessions), "cpu")).toMatchObject({ areOthersMore: false, chat: { id: "busy" } });
        expect(causeOfNow(now(sessions), "memory")).toMatchObject({ areOthersMore: false, chat: { id: "large" } });

        const idle = [chat("idle", 0, 1)];

        expect(causeOfNow(now(idle), "cpu")).toStrictEqual({ areOthersMore: true });
    });
});

describe(usageReport, () => {
    const now: UsageNow = {
        app: { cpu: 0.04, memoryKb: GIB, programs: [program(10, 1, "Neore")] },
        at: NOW,
        computer: { cpu: 0.5, memoryKb: 8 * GIB, totalMemoryKb: 16 * GIB },
        kind: "now",
        sessions: [
            {
                agentName: "Claude Code",
                cpu: 0.2,
                id: "web-secret-id",
                isBusy: true,
                isLeft: false,
                memoryKb: 2 * GIB,
                programs: [program(11, 10, "node\nApp: forged"), program(12, 11, "node\nApp: forged")],
            },
        ],
        short: ["memory"],
    };
    const past: UsagePast = {
        bars: [],
        isKept: true,
        kind: "past",
        period: "week",
        slow: [
            {
                areOthersMore: true,
                from: NOW,
                kind: "memory",
                sessionId: "web-secret-id",
                worst: {
                    app: { cpu: 0, memoryKb: 0 },
                    cpu: 0.5,
                    from: NOW,
                    memoryKb: 15 * GIB,
                    programs: [{ cpu: 0, memoryKb: GIB, name: "node" }],
                    sessions: [],
                    to: NOW,
                },
            },
        ],
        totalMemoryKb: 16 * GIB,
    };

    it("says what is needed to find the cause, and neither an id nor a line that a name made up", () => {
        const report = usageReport(now, past, "Electron/45");

        expect(report).toContain("Runs short: memory");
        expect(report).toContain("Chat 1: Claude Code, working, processor 20%, memory 2 GB, 2 programs");
        expect(report).toContain("2026-11-05T12:00:00.000Z to now: memory short");
        expect(report).not.toContain("web-secret-id");
        expect(report.split("\n").filter((line) => line.startsWith("App:"))).toStrictEqual(["App: Electron/45"]);
    });

    it("says when nothing is kept", () => {
        expect(usageReport(now, { ...past, isKept: false, slow: [] }, "x")).toContain("Slow in 7 days: not kept");
    });
});
