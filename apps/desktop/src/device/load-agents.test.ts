// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProcessReader, ProcessUsage } from "./load-agents";
import { createAgentLoadSampler, linuxProcessReader, parsePsUsage } from "./load-agents";

const CLAUDE = { agentName: "Claude Code", pids: [100], sessionId: "web-1" };
const CODEX = { agentName: "Codex", pids: [200], sessionId: "web-2" };
const SHORT_OF_MEMORY = { highCpu: false, lowDisk: false, lowMemory: true };
const BUSY = { highCpu: true, lowDisk: false, lowMemory: false };

describe("the heaviest coding agent", () => {
    let proc: string;

    /** A `/proc` entry; `ticks` are utime, stime, cutime and cstime. */
    const addProcess = async (pid: number, ppid: number, residentKb: number, ticks: [number, number, number, number] = [0, 0, 0, 0]): Promise<void> => {
        await mkdir(path.join(proc, String(pid)), { recursive: true });
        // A name with a space and a bracket, which the fields after it must survive.
        await writeFile(path.join(proc, String(pid), "stat"), `${String(pid)} (a) b) S ${String(ppid)} 1 1 0 -1 0 0 0 0 0 ${ticks.join(" ")} 20 0 1 0\n`);
        await writeFile(path.join(proc, String(pid), "status"), `Name:\ta\nVmPeak:\t999999 kB\nVmRSS:\t${String(residentKb)} kB\n`);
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

        const sample = createAgentLoadSampler(linuxProcessReader(proc));

        await expect(sample([CODEX, CLAUDE], SHORT_OF_MEMORY)).resolves.toStrictEqual({ memory: { agent: "Claude Code", amount: 6300, sessionId: "web-1" } });
    });

    it("counts the commands the app runs for a session, which are not below its agent, once each", async () => {
        await addProcess(100, 1, 100 * 1024);
        await addProcess(200, 1, 300 * 1024);
        await addProcess(300, 1, 500 * 1024);
        await addProcess(301, 300, 500 * 1024);

        const sample = createAgentLoadSampler(linuxProcessReader(proc));
        // A terminal whose shell is already below the agent is not counted twice, and one that just ended is not there.
        const withTerminals = { ...CLAUDE, pids: [100, 300, 301, 999] };

        await expect(sample([CODEX, withTerminals], SHORT_OF_MEMORY)).resolves.toStrictEqual({ memory: { agent: "Claude Code", amount: 1100, sessionId: "web-1" } });
    });

    it("judges the processor share from two readings, counting what an ended child used", async () => {
        let clock = 0;
        const reader = linuxProcessReader(proc);
        const sample = createAgentLoadSampler({ ...reader, cores: 4 }, () => clock);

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

        const sample = createAgentLoadSampler({ cores: 8, cpu: "now", memoryKb: async (row) => row.memoryKb ?? 0, table: async () => rows });

        await expect(sample([CLAUDE], { highCpu: true, lowDisk: false, lowMemory: true })).resolves.toStrictEqual({
            cpu: { agent: "Claude Code", amount: 25, sessionId: "web-1" },
            memory: { agent: "Claude Code", amount: 3, sessionId: "web-1" },
        });
    });
});
