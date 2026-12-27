// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProcessReader, ProcessUsage } from "./load-agents";
import { createAgentLoadSampler, linuxProcessReader, parsePsUsage } from "./load-agents";

const CLAUDE = { agentName: "Claude Code", busy: true, commandsEnded: 0, pids: [100], sessionId: "web-1" };
const CODEX = { agentName: "Codex", busy: true, commandsEnded: 0, pids: [200], sessionId: "web-2" };
const GIB_IN_KB = 1024 * 1024;
const SHORT_OF_MEMORY = { highCpu: false, lowDisk: false, lowMemory: true };
const BUSY = { highCpu: true, lowDisk: false, lowMemory: false };

describe("the heaviest coding agent", () => {
    let proc: string;

    /** The fake `/proc` of a computer with 16 GiB and four cores. */
    const computer = (): ProcessReader => {
        return { ...linuxProcessReader(proc), cores: 4, totalMemoryKb: 16 * GIB_IN_KB };
    };

    /** A `/proc` entry; `ticks` are utime, stime, cutime and cstime, and `started` its start since boot. */
    const addProcess = async (
        pid: number,
        ppid: number,
        residentKb: number,
        ticks: [number, number, number, number] = [0, 0, 0, 0],
        started = 1,
    ): Promise<void> => {
        await mkdir(path.join(proc, String(pid)), { recursive: true });
        // A name with a space and a bracket, which the fields after it must survive.
        await writeFile(path.join(proc, String(pid), "stat"), `${String(pid)} (a) b) S ${String(ppid)} 1 1 0 -1 0 0 0 0 0 ${ticks.join(" ")} 20 0 1 0 ${String(started)}\n`);
        await writeFile(path.join(proc, String(pid), "status"), `Name:\ta\nVmRSS:\t999999999 kB\nRssAnon:\t${String(residentKb)} kB\nRssFile:\t999999 kB\n`);
    };

    beforeEach(async () => {
        proc = await mkdtemp(path.join(tmpdir(), "neore-proc-"));
    });

    afterEach(async () => {
        await rm(proc, { force: true, recursive: true });
    });

    it("counts the memory of the whole tree, from /proc", async () => {
        await addProcess(1, 0, 5_000_000);
        await addProcess(100, 1, 100 * 1024);
        await addProcess(101, 100, 200 * 1024);
        // A grandchild: the build the agent started is the agent's.
        await addProcess(102, 101, 6000 * 1024);
        await addProcess(200, 1, 900 * 1024);

        const sample = createAgentLoadSampler(computer());

        await expect(sample([CODEX, CLAUDE], SHORT_OF_MEMORY)).resolves.toStrictEqual({ memory: { agent: "Claude Code", amount: 6300, sessionId: "web-1" } });
    });

    it("counts the commands the app runs for a session, which are not below its agent, once each", async () => {
        await addProcess(100, 1, 100 * 1024);
        await addProcess(200, 1, 300 * 1024);
        await addProcess(300, 1, 500 * 1024);
        await addProcess(301, 300, 500 * 1024);

        const sample = createAgentLoadSampler(computer());
        // A terminal whose shell is already below the agent is not counted twice, and one that just ended is not there.
        const withTerminals = { ...CLAUDE, pids: [100, 300, 301, 999] };

        await expect(sample([CODEX, withTerminals], SHORT_OF_MEMORY)).resolves.toStrictEqual({ memory: { agent: "Claude Code", amount: 1100, sessionId: "web-1" } });
    });

    it("judges the processor share from two readings, counting what an ended child used", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        await addProcess(100, 1, 1, [100, 0, 0, 0]);
        await addProcess(101, 100, 1, [500, 0, 0, 0]);
        await addProcess(200, 1, 1, [100, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});

        // Ten seconds of four cores are 4000 ticks. The child ended: its 500 and 2000 more are now its parent's `cutime`.
        clock = 30_000;
        await rm(path.join(proc, "101"), { recursive: true });
        await addProcess(100, 1, 1, [100, 0, 2500 + 4000, 0]);
        await addProcess(200, 1, 1, [1300, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 50, sessionId: "web-1" } });

        // Too soon for another reading: the same answer, unless that session is gone.
        clock = 31_000;
        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toMatchObject({ cpu: { sessionId: "web-1" } });
        await expect(sample([CODEX], BUSY)).resolves.toStrictEqual({});

        // After a long gap nothing seen before counts.
        clock = 600_000;
        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("names nobody for the processor when the only heavy command has ended, then judges again", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        // The agent at 100 runs one command of the app's, a root of its own, which does all of its work.
        await addProcess(100, 1, 1);
        await addProcess(300, 1, 1);
        await addProcess(200, 1, 1);
        await sample([{ ...CLAUDE, pids: [100, 300] }, CODEX], BUSY);

        // It used 100 seconds and ended just before this reading: Codex's 15 are not the most.
        clock = 30_000;
        await rm(path.join(proc, "300"), { recursive: true });
        await addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([{ ...CLAUDE, commandsEnded: 1 }, CODEX], BUSY)).resolves.toStrictEqual({});

        clock = 60_000;
        await addProcess(200, 1, 1, [3500, 0, 0, 0]);

        await expect(sample([{ ...CLAUDE, commandsEnded: 1 }, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Codex", amount: 17, sessionId: "web-2" } });
    });

    it.each([
        ["a command started and ended between two readings", { ...CLAUDE, commandsEnded: 1 }],
        ["a command's shell ended while the table was read", { ...CLAUDE, pids: [100, 999] }],
    ])("names nobody for the processor when %s", async (_case, claude) => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        await addProcess(100, 1, 1);
        await addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        clock = 30_000;
        await addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([claude, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("names nobody for the processor when an orphan's history cannot be told apart", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        await addProcess(100, 1, 1);
        await addProcess(101, 100, 1);
        // It has used 500 seconds; its shell then exits, and it ends waited for by somebody outside the session.
        await addProcess(102, 101, 1, [50_000, 0, 0, 0]);
        await addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        clock = 30_000;
        await rm(path.join(proc, "101"), { recursive: true });
        await rm(path.join(proc, "102"), { recursive: true });
        await addProcess(100, 1, 1, [6000, 0, 100, 0]);
        await addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("counts a session opened since the last reading from its start", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        await addProcess(200, 1, 1);
        await sample([CODEX], BUSY);

        // Its 100 seconds are the most, though there was nothing of it to compare with.
        clock = 30_000;
        await addProcess(100, 1, 1, [10_000, 0, 0, 0], 2);
        await addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 83, sessionId: "web-1" } });
    });

    it("names nobody for more than the computer can have done, as when a child is read before its parent took it over", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        await addProcess(100, 1, 1);
        await addProcess(101, 100, 1, [50_000, 0, 0, 0]);
        await addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        // The child was still there when it was read, and its 500 seconds were in its parent by the time that was.
        clock = 30_000;
        await addProcess(100, 1, 1, [0, 0, 50_100, 0]);
        await addProcess(101, 100, 1, [50_100, 0, 0, 0]);
        await addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("does not hold commands that ended before the warning against its first report", async () => {
        const sample = createAgentLoadSampler({ cores: 4, cpu: "now", memoryKb: async () => 0, table: async () => [{ cpu: 3, pid: 100, ppid: 1 }], totalMemoryKb: 1024 });
        const claude = { ...CLAUDE, commandsEnded: 5 };
        const measured = { cpu: { agent: "Claude Code", amount: 75, sessionId: "web-1" } };

        await sample([claude], { highCpu: false, lowDisk: false, lowMemory: false });

        await expect(sample([claude], BUSY)).resolves.toStrictEqual(measured);
        // A session opened again counts its commands anew: fewer is a change too.
        await expect(sample([{ ...claude, commandsEnded: 1 }], BUSY)).resolves.toStrictEqual({});
    });

    it("repeats an answer only for the turn it was measured in", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);
        const first = { ...CLAUDE, turnId: "turn-one" };

        await addProcess(100, 1, 1);
        await sample([first], BUSY);
        clock = 30_000;
        await addProcess(100, 1, 1, [6000, 0, 0, 0]);

        const measured = { cpu: { agent: "Claude Code", amount: 50, sessionId: "web-1", turnId: "turn-one" } };

        await expect(sample([first], BUSY)).resolves.toStrictEqual(measured);
        // A window gaining focus beats again within the interval.
        clock = 31_000;
        await expect(sample([first], BUSY)).resolves.toStrictEqual(measured);
        await expect(sample([{ ...first, turnId: "turn-two" }], BUSY)).resolves.toStrictEqual({});
        await expect(sample([{ ...first, commandsEnded: 1 }], BUSY)).resolves.toStrictEqual({});
    });

    it("does not lose an agent's work when a command leaves its tree still running", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        await addProcess(100, 1, 1);
        await addProcess(101, 100, 1);
        // `cmd &` under a shell that then exits: it goes on, below nobody of the session.
        await addProcess(102, 101, 1, [50_000, 0, 0, 0]);
        await addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        clock = 30_000;
        await rm(path.join(proc, "101"), { recursive: true });
        await addProcess(102, 1, 1, [56_000, 0, 0, 0]);
        await addProcess(100, 1, 1, [6000, 0, 0, 0]);
        await addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 50, sessionId: "web-1" } });
    });

    it("counts a pid used again as another process, from its start", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        await addProcess(100, 1, 1, [9000, 0, 0, 0]);
        await sample([CLAUDE], BUSY);

        clock = 30_000;
        await addProcess(100, 1, 1, [3000, 0, 0, 0], 2);

        await expect(sample([CLAUDE], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 25, sessionId: "web-1" } });
    });

    it("names an idle agent that holds the memory, never for the processor", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);
        const idle = { ...CLAUDE, busy: false };
        const both = { highCpu: true, lowDisk: false, lowMemory: true };

        await addProcess(100, 1, 2 * GIB_IN_KB);
        await addProcess(200, 1, GIB_IN_KB);
        await sample([idle, CODEX], both);

        clock = 30_000;
        await addProcess(100, 1, 2 * GIB_IN_KB, [8000, 0, 0, 0]);
        await addProcess(200, 1, GIB_IN_KB, [2000, 0, 0, 0]);

        await expect(sample([idle, CODEX], both)).resolves.toStrictEqual({
            cpu: { agent: "Codex", amount: 17, sessionId: "web-2" },
            memory: { agent: "Claude Code", amount: 2048, sessionId: "web-1" },
        });
    });

    it("names nobody for a share too small to be what the computer is short of", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);
        const both = { highCpu: true, lowDisk: false, lowMemory: true };

        // 5% of 16 GiB is 819 MiB; 10% of four cores for 30 seconds is 1200 ticks.
        await addProcess(100, 1, 800 * 1024);
        await sample([CLAUDE], both);

        clock = 30_000;
        await addProcess(100, 1, 800 * 1024, [1100, 0, 0, 0]);

        await expect(sample([CLAUDE], both)).resolves.toStrictEqual({});
    });

    it("reads the memory of a large tree a batch at a time", async () => {
        let open = 0;
        let most = 0;
        const rows = Array.from({ length: 200 }, (_, index) => {
            return { cpu: 0, pid: 100 + index, ppid: index === 0 ? 1 : 100 };
        });
        const sample = createAgentLoadSampler({
            cores: 1,
            cpu: "now",
            memoryKb: async () => {
                open += 1;
                most = Math.max(most, open);
                await Promise.resolve();
                open -= 1;

                return 1024;
            },
            table: async () => rows,
            totalMemoryKb: 1024,
        });

        await expect(sample([CLAUDE], SHORT_OF_MEMORY)).resolves.toMatchObject({ memory: { amount: 200 } });
        expect(most).toBe(64);
    });

    it("reads nothing while neither warning is raised, and names nobody without a reader, a session or a reading", async () => {
        let reads = 0;
        const reader: ProcessReader = {
            cores: 1,
            cpu: "now",
            memoryKb: async () => 2048,
            table: async (): Promise<ProcessUsage[]> => {
                reads += 1;

                return [{ cpu: 0.5, pid: 100, ppid: 1 }];
            },
            totalMemoryKb: 1024,
        };
        const sample = createAgentLoadSampler(reader);

        await expect(sample([CLAUDE], { highCpu: false, lowDisk: true, lowMemory: false })).resolves.toStrictEqual({});
        await expect(sample([], SHORT_OF_MEMORY)).resolves.toStrictEqual({});
        expect(reads).toBe(0);
        await expect(sample([CODEX], SHORT_OF_MEMORY)).resolves.toStrictEqual({});
        await expect(createAgentLoadSampler(undefined)([CLAUDE], SHORT_OF_MEMORY)).resolves.toStrictEqual({});
        await expect(
            createAgentLoadSampler({
                ...reader,
                table: async () => {
                    throw new Error("no ps");
                },
            })([CLAUDE], SHORT_OF_MEMORY),
        ).resolves.toStrictEqual({});
        // A reading that hangs is given up on, so the report goes out.
        vi.useFakeTimers();
        const hung = createAgentLoadSampler({ ...reader, table: async () => await new Promise<never>(() => {}) })([CLAUDE], SHORT_OF_MEMORY);

        await vi.advanceTimersByTimeAsync(500);
        await expect(hung).resolves.toStrictEqual({});
        vi.useRealTimers();
    });

    it("reads ps: resident KiB and percent of one core", async () => {
        const rows = parsePsUsage("  100     1  2048  50.0\n  101   100  1024 150.0\nheader garbage\n");

        expect(rows).toStrictEqual([
            { cpu: 0.5, memoryKb: 2048, pid: 100, ppid: 1 },
            { cpu: 1.5, memoryKb: 1024, pid: 101, ppid: 100 },
        ]);

        const sample = createAgentLoadSampler({ cores: 8, cpu: "now", memoryKb: async (row) => row.memoryKb ?? 0, table: async () => rows, totalMemoryKb: 1024 });

        await expect(sample([CLAUDE], { highCpu: true, lowDisk: false, lowMemory: true })).resolves.toStrictEqual({
            cpu: { agent: "Claude Code", amount: 25, sessionId: "web-1" },
            memory: { agent: "Claude Code", amount: 3, sessionId: "web-1" },
        });
    });
});
