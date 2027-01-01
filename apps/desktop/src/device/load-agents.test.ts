// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { descendantsOf } from "../acp/ports/process-table";
import type { ProcessReader } from "./load-agents";
import { createAgentLoadSampler, systemProcessReader } from "./load-agents";
import type { ProcessUsage } from "./usage/spent";

const CLAUDE = { agentName: "Claude Code", busy: true, commandsEnded: 0, pids: [100], sessionId: "web-1" };
const CODEX = { agentName: "Codex", busy: true, commandsEnded: 0, pids: [200], sessionId: "web-2" };
const GIB_IN_KB = 1024 * 1024;
const SHORT_OF_MEMORY = { highCpu: false, lowDisk: false, lowMemory: true };
/** What the core says beside the figures, of no matter here. */
const PLAIN = { group: 0, hasEnded: false, name: "node", servesEveryone: false };
const BUSY = { highCpu: true, lowDisk: false, lowMemory: false };

describe("the heaviest coding agent", () => {
    /** The processes of a computer with 16 GiB and four cores, by pid. */
    const processes = new Map<number, ProcessUsage>();

    /** Reads {@link processes} as the core reads the system's. */
    const computer = (): ProcessReader => {
        return {
            cores: 4,
            table: async (roots, known) => {
                const table = Array.from(processes, ([, row]) => row);
                const wanted = new Set([
                    ...roots.flatMap((root) => [root, ...descendantsOf(table, root).map(({ pid }) => pid)]),
                    ...known.filter(({ pid, started }) => processes.get(pid)?.started === started).map(({ pid }) => pid),
                ]);

                return table.filter(({ pid }) => wanted.has(pid));
            },
            totalMemoryKb: 16 * GIB_IN_KB,
        };
    };

    /** `ticks` are hundredths of a second: its own time in two parts, then that of the children it waited for. */
    const addProcess = (pid: number, ppid: number, residentKb: number, ticks: [number, number, number, number] = [0, 0, 0, 0], started = 1): void => {
        const [user, system, childUser, childSystem] = ticks;

        processes.set(pid, { ...PLAIN, cpu: (user + system) / 100, memoryKb: residentKb, pid, ppid, reaped: (childUser + childSystem) / 100, started });
    };

    beforeEach(() => {
        processes.clear();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("counts the memory of the whole tree", async () => {
        addProcess(1, 0, 5_000_000);
        addProcess(100, 1, 100 * 1024);
        addProcess(101, 100, 200 * 1024);
        // A grandchild: the build the agent started is the agent's.
        addProcess(102, 101, 6000 * 1024);
        addProcess(200, 1, 900 * 1024);

        const sample = createAgentLoadSampler(computer());

        await expect(sample([CODEX, CLAUDE], SHORT_OF_MEMORY)).resolves.toStrictEqual({ memory: { agent: "Claude Code", amount: 6300, sessionId: "web-1" } });
    });

    it("counts the commands the app runs for a session, which are not below its agent, once each", async () => {
        addProcess(100, 1, 100 * 1024);
        addProcess(200, 1, 300 * 1024);
        addProcess(300, 1, 500 * 1024);
        addProcess(301, 300, 500 * 1024);

        const sample = createAgentLoadSampler(computer());
        // A terminal whose shell is already below the agent is not counted twice, and one that just ended is not there.
        const withTerminals = { ...CLAUDE, pids: [100, 300, 301, 999] };

        await expect(sample([CODEX, withTerminals], SHORT_OF_MEMORY)).resolves.toStrictEqual({ memory: { agent: "Claude Code", amount: 1100, sessionId: "web-1" } });
    });

    it("judges the processor share from two readings, counting what an ended child used", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(100, 1, 1, [100, 0, 0, 0]);
        addProcess(101, 100, 1, [500, 0, 0, 0]);
        addProcess(200, 1, 1, [100, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});

        // Ten seconds of four cores are 4000 ticks. The child ended: its 500 and 2000 more are now its parent's `cutime`.
        clock = 30_000;
        processes.delete(101);
        addProcess(100, 1, 1, [100, 0, 2500 + 4000, 0]);
        addProcess(200, 1, 1, [1300, 0, 0, 0]);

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
        addProcess(100, 1, 1);
        addProcess(300, 1, 1);
        addProcess(200, 1, 1);
        await sample([{ ...CLAUDE, pids: [100, 300] }, CODEX], BUSY);

        // It used 100 seconds and ended just before this reading: Codex's 15 are not the most.
        clock = 30_000;
        processes.delete(300);
        addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([{ ...CLAUDE, commandsEnded: 1 }, CODEX], BUSY)).resolves.toStrictEqual({});

        clock = 60_000;
        addProcess(200, 1, 1, [3500, 0, 0, 0]);

        await expect(sample([{ ...CLAUDE, commandsEnded: 1 }, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Codex", amount: 17, sessionId: "web-2" } });
    });

    it.each([
        ["a command started and ended between two readings", { ...CLAUDE, commandsEnded: 1 }],
        ["a command's shell ended while the table was read", { ...CLAUDE, pids: [100, 999] }],
    ])("names nobody for the processor when %s", async (_case, claude) => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(100, 1, 1);
        addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        clock = 30_000;
        addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([claude, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("names nobody for the processor when an orphan's history cannot be told apart", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(100, 1, 1);
        addProcess(101, 100, 1);
        // It has used 500 seconds; its shell then exits, and it ends waited for by somebody outside the session.
        addProcess(102, 101, 1, [50_000, 0, 0, 0]);
        addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        clock = 30_000;
        processes.delete(101);
        processes.delete(102);
        addProcess(100, 1, 1, [6000, 0, 100, 0]);
        addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("counts a session opened since the last reading from its start", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(200, 1, 1);
        await sample([CODEX], BUSY);

        // Its 100 seconds are the most, though there was nothing of it to compare with.
        clock = 30_000;
        addProcess(100, 1, 1, [10_000, 0, 0, 0], 2);
        addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 83, sessionId: "web-1" } });
    });

    it("names nobody for more than the computer can have done, as when a child is read before its parent took it over", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(100, 1, 1);
        addProcess(101, 100, 1, [50_000, 0, 0, 0]);
        addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        // The child was still there when it was read, and its 500 seconds were in its parent by the time that was.
        clock = 30_000;
        addProcess(100, 1, 1, [0, 0, 50_100, 0]);
        addProcess(101, 100, 1, [50_100, 0, 0, 0]);
        addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("names nobody when a session's processes did more together than the computer can have done", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(100, 1, 1);
        addProcess(101, 100, 1);
        addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        // 30 seconds of four cores are 120: the child's 80 were read with it and again with its parent, and neither alone is too much.
        clock = 30_000;
        addProcess(100, 1, 1, [0, 0, 8000, 0]);
        addProcess(101, 100, 1, [8000, 0, 0, 0]);
        addProcess(200, 1, 1, [9000, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("does not hold commands that ended before the warning against its first share", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);
        const claude = { ...CLAUDE, commandsEnded: 5 };

        addProcess(100, 1, 1);
        await sample([claude], { highCpu: false, lowDisk: false, lowMemory: false });
        await sample([claude], BUSY);
        clock = 30_000;
        addProcess(100, 1, 1, [9000, 0, 0, 0]);

        await expect(sample([claude], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 75, sessionId: "web-1" } });

        // A session opened again counts its commands anew: fewer is a change too.
        clock = 60_000;
        addProcess(100, 1, 1, [18_000, 0, 0, 0]);

        await expect(sample([{ ...claude, commandsEnded: 1 }], BUSY)).resolves.toStrictEqual({});
    });

    it("repeats an answer only for the turn it was measured in", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);
        const first = { ...CLAUDE, turnId: "turn-one" };

        addProcess(100, 1, 1);
        await sample([first], BUSY);
        clock = 30_000;
        addProcess(100, 1, 1, [6000, 0, 0, 0]);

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

        addProcess(100, 1, 1);
        addProcess(101, 100, 1);
        // `cmd &` under a shell that then exits: it goes on, below nobody of the session.
        addProcess(102, 101, 1, [50_000, 0, 0, 0]);
        addProcess(200, 1, 1);
        await sample([CLAUDE, CODEX], BUSY);

        clock = 30_000;
        processes.delete(101);
        addProcess(102, 1, 1, [56_000, 0, 0, 0]);
        addProcess(100, 1, 1, [6000, 0, 0, 0]);
        addProcess(200, 1, 1, [1500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 50, sessionId: "web-1" } });
    });

    it("counts a pid used again as another process, from its start", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(100, 1, 1, [9000, 0, 0, 0]);
        await sample([CLAUDE], BUSY);

        clock = 30_000;
        addProcess(100, 1, 1, [3000, 0, 0, 0], 2);

        await expect(sample([CLAUDE], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 25, sessionId: "web-1" } });
    });

    it("names an idle agent that holds the memory, never for the processor", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);
        const idle = { ...CLAUDE, busy: false };
        const both = { highCpu: true, lowDisk: false, lowMemory: true };

        addProcess(100, 1, 2 * GIB_IN_KB);
        addProcess(200, 1, GIB_IN_KB);
        await sample([idle, CODEX], both);

        clock = 30_000;
        addProcess(100, 1, 2 * GIB_IN_KB, [8000, 0, 0, 0]);
        addProcess(200, 1, GIB_IN_KB, [2000, 0, 0, 0]);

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
        addProcess(100, 1, 800 * 1024);
        await sample([CLAUDE], both);

        clock = 30_000;
        addProcess(100, 1, 800 * 1024, [1100, 0, 0, 0]);

        await expect(sample([CLAUDE], both)).resolves.toStrictEqual({});
    });

    it("names a session beside one with a command of another user only above half of the computer", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        addProcess(100, 1, 1);
        addProcess(200, 1, 1);
        // `sudo`: the system does not tell what it uses, and it may be the most.
        processes.set(201, { ...PLAIN, pid: 201, ppid: 200, started: 1 });
        await sample([CLAUDE, CODEX], BUSY);

        clock = 30_000;
        addProcess(100, 1, 1, [5900, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});

        clock = 60_000;
        addProcess(100, 1, 1, [12_500, 0, 0, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({ cpu: { agent: "Claude Code", amount: 55, sessionId: "web-1" } });

        // It ended: its parent now holds its whole life, and nobody knows how much of that is new.
        clock = 90_000;
        processes.delete(201);
        addProcess(200, 1, 1, [0, 0, 9000, 0]);

        await expect(sample([CLAUDE, CODEX], BUSY)).resolves.toStrictEqual({});
    });

    it("does not charge a process with its whole life after a reading without its figures", async () => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);

        processes.set(100, { ...PLAIN, pid: 100, ppid: 1, started: 1 });
        await sample([CLAUDE], BUSY);

        // 90 of these seconds are from before.
        clock = 30_000;
        addProcess(100, 1, 1, [9000, 0, 0, 0]);

        await expect(sample([CLAUDE], BUSY)).resolves.toStrictEqual({});

        clock = 60_000;
        addProcess(100, 1, 1, [15_000, 0, 0, 0]);

        await expect(sample([CLAUDE], BUSY)).resolves.toMatchObject({ cpu: { amount: 50 } });
    });

    it.each([
        ["names it alone, for the least it can have used", [CLAUDE], 1500, { cpu: { agent: "Claude Code", amount: 13, sessionId: "web-1" } }],
        ["does not name it beside another, which may have used more", [CLAUDE, CODEX], 5900, {}],
        ["names it beside another above half of the computer", [CLAUDE, CODEX], 6600, { cpu: { agent: "Claude Code", amount: 55, sessionId: "web-1" } }],
    ])("where what an ended command used is lost (Windows), %s", async (_case, sessions, ticks, named) => {
        let clock = 0;
        const sample = createAgentLoadSampler(computer(), () => clock);
        const add = (pid: number, ppid: number, used: number): void => {
            processes.set(pid, { ...PLAIN, cpu: used / 100, memoryKb: 1, pid, ppid, started: 1 });
        };

        add(100, 1, 0);
        add(101, 100, 5000);
        add(200, 1, 0);
        await sample(sessions, BUSY);

        clock = 30_000;
        processes.delete(101);
        add(100, 1, ticks);

        await expect(sample(sessions, BUSY)).resolves.toStrictEqual(named);
    });

    it("reads nothing while neither warning is raised, and names nobody without a reader, a session or a reading", async () => {
        let reads = 0;
        const reader: ProcessReader = {
            cores: 1,
            table: async (): Promise<ProcessUsage[]> => {
                reads += 1;

                return [{ ...PLAIN, cpu: 0.5, memoryKb: 2048, pid: 100, ppid: 1, started: 1 }];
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
                    throw new Error("no list");
                },
            })([CLAUDE], SHORT_OF_MEMORY),
        ).resolves.toStrictEqual({});
        // A reading that hangs is given up on, so the report goes out.
        vi.useFakeTimers();
        const hung = createAgentLoadSampler({ ...reader, table: async () => await new Promise<never>(() => {}) })([CLAUDE], SHORT_OF_MEMORY);

        await vi.advanceTimersByTimeAsync(500);
        await expect(hung).resolves.toStrictEqual({});
    });

    it("counts what runs in a scope once, with the scope", async () => {
        const sample = createAgentLoadSampler(computer());

        // The root of a scope has the figures of all in it.
        addProcess(100, 1, 3 * GIB_IN_KB);
        processes.set(101, { ...PLAIN, cpu: 0, memoryKb: 2 * GIB_IN_KB, pid: 101, ppid: 100, reaped: 0, started: 1, within: 100 });

        await expect(sample([CLAUDE], SHORT_OF_MEMORY)).resolves.toMatchObject({ memory: { amount: 3072 } });
    });

    it("reads the computer through the core, and nothing where the core is missing", async () => {
        const reader = systemProcessReader(() => computer().table);

        addProcess(100, 1, 1);

        await expect(reader?.table([100], [], [])).resolves.toMatchObject([{ pid: 100 }]);
        expect(
            systemProcessReader(() => {
                throw new Error("no addon");
            }),
        ).toBeUndefined();
    });
});
