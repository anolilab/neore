// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LoadWarnings } from "../load";
import type { LiveSession } from "./owners";
import type { ProcessUsage } from "./spent";
import type { UsageWatcherOptions } from "./watcher";
import { UsageWatcher } from "./watcher";

const HEARTBEAT = 30_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = 1_800_000_000_000;
const APP = 10;
const CHAT = { commandsEnded: 0, pids: [100], sessionId: "chat" };
const GIB = 1024 * 1024;
const FINE: LoadWarnings = { highCpu: false, lowDisk: false, lowMemory: false };

describe(UsageWatcher, () => {
    let folder: string;
    let file: string;
    let warnings: LoadWarnings;
    let sessions: LiveSession[];
    let processes: Map<number, ProcessUsage>;
    let power: ReturnType<UsageWatcherOptions["power"]>;
    const read = vi.fn<NonNullable<UsageWatcherOptions["read"]>>();
    const made: UsageWatcher[] = [];

    /** A computer of four cores, of which one is always busy. */
    const watcher = (more: Partial<UsageWatcherOptions> = {}): UsageWatcher => {
        const usage = new UsageWatcher({
            appPid: APP,
            computer: () => {
                return { cpu: { busy: Date.now(), total: Date.now() * 4 }, memory: { availableKb: 4 * GIB, totalKb: 16 * GIB } };
            },
            cores: 4,
            file,
            isOn: true,
            log: (message) => {
                throw new Error(message);
            },
            now: Date.now,
            power: () => power,
            read,
            readNow: read,
            sessions: () => sessions,
            uptime: () => Date.now() - START + HOUR,
            warnings: () => warnings,
            ...more,
        });

        made.push(usage);

        return usage;
    };

    const add = (pid: number, ppid: number, cpu = 0, memoryKb = GIB, reaped = 0): void => {
        processes.set(pid, { cpu, group: 0, hasEnded: false, memoryKb, name: "node", pid, ppid, reaped, servesEveryone: false, started: 1 });
    };

    /** Heartbeats of the page for `ms`, with what `each` does before one. */
    const beats = async (usage: UsageWatcher, ms: number, each: () => void = () => {}): Promise<void> => {
        for (let passed = 0; passed < ms; passed += HEARTBEAT) {
            // eslint-disable-next-line no-await-in-loop -- time passes in order
            await vi.advanceTimersByTimeAsync(HEARTBEAT);
            each();
            // eslint-disable-next-line no-await-in-loop -- as above
            await usage.beat();
        }
    };

    beforeEach(() => {
        vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout"] });
        folder = mkdtempSync(path.join(tmpdir(), "neore-usage-"));
        file = path.join(folder, "usage-history.json");
        warnings = FINE;
        sessions = [CHAT];
        processes = new Map();
        power = { lowPower: false, onBattery: false };
        add(APP, 1);
        add(100, APP);
        read.mockReset();
        read.mockImplementation(async (roots, known) => {
            const wanted = new Set([...roots, ...known.map(({ pid }) => pid)]);

            return Array.from(processes, ([, row]) => row).filter(({ pid, ppid }) => wanted.has(pid) || wanted.has(ppid));
        });
    });

    afterEach(async () => {
        vi.useRealTimers();

        for (const usage of made) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await usage.written;
            usage.close();
        }

        made.length = 0;
        rmSync(folder, { force: true, recursive: true });
    });

    it("measures 60 times in an hour with an agent, with no timer of its own", async () => {
        const usage = watcher();

        await beats(usage, HOUR, () => {
            expect(vi.getTimerCount()).toBe(0);
        });

        // 60 times at most 2 milliseconds (`device-core/tests/usage.rs`) are far below 0.05 % of a core, 1.8 seconds.
        expect(read).toHaveBeenCalledTimes(60);
        expect(usage.history.spans).toHaveLength(59);
    });

    it("measures nothing while no agent runs, and has no timer", async () => {
        sessions = [];

        const usage = watcher();

        await beats(usage, HOUR);
        warnings = { ...FINE, lowMemory: true };
        await beats(usage, HOUR);

        expect(read).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(usage.history.spans).toStrictEqual([]);
    });

    it("gives the true average of the time between two readings, and leaves the app and the chats apart", async () => {
        const usage = watcher();
        let used = 0;

        // Two of four cores for the chat.
        await beats(usage, 2 * MINUTE, () => {
            used += (HEARTBEAT / 1000) * 2;
            add(100, APP, used);
        });

        expect(usage.history.spans).toStrictEqual([
            {
                app: { cpu: 0, memoryKb: GIB },
                cpu: 0.25,
                from: START + HEARTBEAT,
                memoryKb: 12 * GIB,
                sessions: [{ cpu: 0.5, id: "chat", isLeft: false, memoryKb: GIB }],
                to: START + HEARTBEAT + MINUTE,
            },
        ]);
    });

    it("counts what a command of an agent used with its chat, never with the app that ran it", async () => {
        const usage = watcher();
        const shares = (): unknown => {
            const { app, sessions: chats } = usage.history.spans.at(-1) ?? {};

            return [app?.cpu, chats?.map(({ cpu, id }) => [id, cpu])];
        };

        // A shell of the app's own, 600 seconds into its work.
        sessions = [
            { ...CHAT, pids: [100, 300] },
            { commandsEnded: 0, pids: [200], sessionId: "other" },
        ];
        add(200, APP);
        add(300, APP, 600);
        await usage.beat();

        // It used 24 more and ended; another began and ended unseen, with 24 of its own. The minute had 240 to give.
        vi.setSystemTime(Date.now() + MINUTE);
        processes.delete(300);
        add(APP, 1, 0, GIB, 648);
        sessions = [
            { ...CHAT, commandsEnded: 2 },
            { commandsEnded: 0, pids: [200], sessionId: "other" },
        ];
        await usage.beat();

        expect(shares()).toStrictEqual([
            0,
            [
                ["chat", 0.2],
                ["other", 0],
            ],
        ]);

        // Of two chats at once it is not known whose it was: nobody's, and least of all the app's.
        vi.setSystemTime(Date.now() + MINUTE);
        add(APP, 1, 0, GIB, 700);
        sessions = [
            { ...CHAT, commandsEnded: 3 },
            { commandsEnded: 1, pids: [200], sessionId: "other" },
        ];
        await usage.beat();

        expect(shares()).toStrictEqual([
            0,
            [
                ["chat", 0],
                ["other", 0],
            ],
        ]);
    });

    it("looks closely at a warning for ten minutes, then as before, and keeps it as one slow time", async () => {
        const usage = watcher();

        await beats(usage, 2 * MINUTE);
        warnings = { ...FINE, lowMemory: true };
        add(101, 100, 0, 6 * GIB);
        read.mockClear();
        await beats(usage, 10 * MINUTE);

        expect(read.mock.calls.length).toBeGreaterThanOrEqual(57);
        expect(read.mock.calls.length).toBeLessThanOrEqual(62);

        read.mockClear();
        await beats(usage, 10 * MINUTE);

        // One each minute, and what the last look and the heartbeat overlap.
        expect(read.mock.calls.length).toBeLessThanOrEqual(12);

        warnings = FINE;
        await beats(usage, 2 * MINUTE);

        expect(usage.history.slow).toHaveLength(1);
        expect(usage.history.slow[0]).toMatchObject({
            kind: "memory",
            to: expect.any(Number) as unknown,
            worst: { programs: [{ memoryKb: 6 * GIB, name: "node", sessionId: "chat" }, {}, {}] },
        });
    });

    it("measures every two seconds for a page, at once, and stops when it is hidden or the screen is locked", async () => {
        sessions = [];

        const usage = watcher();

        usage.setWatched(true);
        await vi.advanceTimersByTimeAsync(20_000);

        expect(read).toHaveBeenCalledTimes(11);

        usage.setLocked(true);
        await vi.advanceTimersByTimeAsync(HOUR);

        expect(read).toHaveBeenCalledTimes(11);

        usage.setLocked(false);
        await vi.advanceTimersByTimeAsync(2000);

        expect(read).toHaveBeenCalledTimes(12);

        usage.setWatched(false);
        await vi.advanceTimersByTimeAsync(HOUR);

        expect(read).toHaveBeenCalledTimes(12);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("answers a page with figures of the last seconds, and goes back to its pace once the page stops asking", async () => {
        sessions = [];

        const usage = watcher();
        const first = usage.look();

        await vi.advanceTimersByTimeAsync(1100);

        const { before, reading, span } = await first;

        expect(reading.at - before.at).toBe(1100);
        expect(span).toMatchObject({ cpu: 0.25, sessions: [] });
        expect(read).toHaveBeenLastCalledWith([APP], [], [], true);

        await vi.advanceTimersByTimeAsync(10_000);
        read.mockClear();
        // One is there already.
        await usage.look();

        expect(read).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(15_000);
        read.mockClear();
        await vi.advanceTimersByTimeAsync(HOUR);

        expect(read).not.toHaveBeenCalled();
    });

    it("answers whoever asks behind a locked screen, with no timer for it", async () => {
        sessions = [];

        const usage = watcher();

        usage.setLocked(true);

        const answer = usage.look();

        await vi.advanceTimersByTimeAsync(1100);

        await expect(answer).resolves.toBeDefined();

        read.mockClear();
        await vi.advanceTimersByTimeAsync(HOUR);

        expect(read).not.toHaveBeenCalled();
    });

    it("answers a page with the week switched off, and keeps nothing", async () => {
        const usage = watcher({ isOn: false });
        const first = usage.look();

        await vi.advanceTimersByTimeAsync(20_000);
        await first;

        expect(usage.history.spans).toStrictEqual([]);
        expect(existsSync(file)).toBe(false);
    });

    it("tells a page that the system cannot be read, and answers it once it can", async () => {
        read.mockRejectedValueOnce(new Error("no list"));

        const usage = watcher({ log: () => {} });

        await expect(usage.look()).rejects.toThrow("could not be read");

        const next = usage.look();

        await vi.advanceTimersByTimeAsync(4000);

        await expect(next).resolves.toBeDefined();
    });

    it("measures every five minutes in low power mode, each with the whole time in it", async () => {
        power = { lowPower: true, onBattery: true };

        const usage = watcher();

        await beats(usage, HOUR);

        expect(read).toHaveBeenCalledTimes(12);
        expect(usage.history.spans).toHaveLength(11);
    });

    it.each([
        [
            "a sleep that was told",
            (usage: UsageWatcher) => {
                usage.slept();
                vi.setSystemTime(Date.now() + HOUR);
                usage.slept();
            },
        ],
        [
            "a sleep that nobody told of",
            () => {
                vi.setSystemTime(Date.now() + HOUR);
            },
        ],
        [
            "a clock that was set back",
            () => {
                vi.setSystemTime(Date.now() - 90 * 1000);
            },
        ],
    ])("leaves a gap for %s, never a zero or a sum of it", async (_case, interrupt) => {
        const usage = watcher();

        add(100, APP, 0);
        await beats(usage, 5 * MINUTE);
        interrupt(usage);
        await beats(usage, 5 * MINUTE);

        const { spans } = usage.history;

        expect(spans.length).toBeGreaterThanOrEqual(5);
        expect(spans.every(({ from, to }) => to - from === MINUTE)).toBe(true);
        expect(spans.every(({ from }, index) => index === 0 || from >= (spans[index - 1]?.to ?? 0))).toBe(true);
    });

    it("ends a slow time when nothing is measured any more", async () => {
        const usage = watcher();

        warnings = { ...FINE, highCpu: true };
        await beats(usage, 5 * MINUTE);

        const last = Date.now();

        sessions = [];
        await beats(usage, MINUTE);

        expect(usage.history.slow).toHaveLength(1);
        expect(usage.history.slow[0]?.to).toBeGreaterThan(last - 10_000);
        expect(usage.history.slow[0]?.to).toBeLessThanOrEqual(last + HEARTBEAT);
    });

    it("finds after a restart what the last run left, and goes on with its week", async () => {
        const first = watcher();

        add(101, 100);
        await beats(first, 5 * MINUTE);
        first.close();

        processes.delete(100);
        add(101, 1);
        sessions = [];

        const second = watcher();

        expect(second.history.spans).toHaveLength(4);

        second.setWatched(true);
        await vi.advanceTimersByTimeAsync(4000);

        expect(second.history.spans.at(-1)?.sessions).toStrictEqual([{ cpu: 0, id: "chat", isLeft: true, memoryKb: GIB }]);
    });

    it("writes nothing over a week that is there and cannot be read now", async () => {
        const log = vi.fn<(message: string) => void>();

        // A folder in the place of the file: there, and no read of it succeeds.
        mkdirSync(file);

        const usage = watcher({ log });

        await beats(usage, 11 * MINUTE);
        await usage.written;
        usage.close();

        expect(statSync(file).isDirectory()).toBe(true);
        expect(readdirSync(folder)).toStrictEqual(["usage-history.json"]);
        expect(log).toHaveBeenCalledTimes(1);
        // What is measured from here on is shown all the same.
        expect(usage.history.spans.length).toBeGreaterThan(0);
    });

    it("names for a Stop what ended sessions left now, never what a live one or the app runs, or what has ended", async () => {
        const usage = watcher();

        add(101, 100);
        add(102, 100);
        add(200, APP);
        sessions = [CHAT, { commandsEnded: 0, pids: [200], sessionId: "other" }];
        await usage.beat();

        await expect(usage.leftovers()).resolves.toStrictEqual(new Map());

        // The first session is over, and one of its programs waits for a parent that never asks.
        sessions = [{ commandsEnded: 0, pids: [200], sessionId: "other" }];
        processes.delete(100);
        add(101, 1);
        processes.set(102, { ...(processes.get(102) as ProcessUsage), hasEnded: true, ppid: 1 });

        const left = await usage.leftovers();

        expect(Array.from(left, ([id, rows]) => [id, rows.map(({ pid }) => pid)])).toStrictEqual([["chat", [101]]]);
    });

    it("writes every ten minutes and as a slow time begins, not with each reading", async () => {
        let now = START;
        const usage = watcher({ now: () => now, uptime: () => now - START });
        const step = async (minutes: number): Promise<void> => {
            for (let minute = 0; minute < minutes; minute += 1) {
                now += MINUTE;
                // eslint-disable-next-line no-await-in-loop -- one after the other
                await usage.beat();
            }
        };

        await step(9);
        expect(existsSync(file)).toBe(false);

        await step(1);
        await usage.written;
        expect(existsSync(file)).toBe(true);

        rmSync(file);
        warnings = { ...FINE, lowMemory: true };
        await step(1);
        await usage.written;
        expect(readFileSync(file, "utf8")).toContain('"kind":"memory"');
    });

    it("holds no name of a program but of the three heaviest of a slow time", async () => {
        const usage = watcher();

        processes.set(101, { ...(processes.get(100) as ProcessUsage), name: "secret-tool", pid: 101, ppid: 100 });
        await beats(usage, 5 * MINUTE);
        usage.close();

        expect(readFileSync(file, "utf8")).not.toContain("secret-tool");
    });

    it("forgets everything when it is switched off, on the disk too, and measures no more", async () => {
        const usage = watcher();

        await beats(usage, 5 * MINUTE);
        writeFileSync(file, "{}");
        // What a write that a crash cut off leaves, and a file of somebody else's.
        writeFileSync(`${file}.1.tmp`, "{}");
        writeFileSync(path.join(folder, "other.json"), "{}");
        usage.setOn(false);
        await usage.written;
        read.mockClear();
        await usage.beat();
        usage.close();

        expect(read).not.toHaveBeenCalled();
        expect(usage.history.spans).toStrictEqual([]);
        expect(readdirSync(folder)).toStrictEqual(["other.json"]);
    });

    it("never fails the report that waits for it", async () => {
        const log = vi.fn();
        const usage = watcher({
            log,
            sessions: () => {
                throw new Error("no sessions");
            },
        });

        await expect(usage.beat()).resolves.toBeUndefined();
        expect(log).toHaveBeenCalledTimes(1);
    });

    it("drops a reading that was under way when everything was forgotten", async () => {
        const usage = watcher();
        let answer: (rows: ProcessUsage[]) => void = () => {};

        await beats(usage, 2 * MINUTE);
        read.mockImplementationOnce(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
                await new Promise((resolve) => {
                    answer = resolve;
                }),
        );
        vi.setSystemTime(Date.now() + MINUTE);

        const beat = usage.beat();

        usage.forget();
        answer(Array.from(processes, ([, row]) => row));
        await beat;
        // Were it kept, the next reading would be compared with it.
        vi.setSystemTime(Date.now() + MINUTE);
        await usage.beat();

        expect(usage.history.spans).toStrictEqual([]);
    });

    it("says once that reading fails, and spans the time once it works again", async () => {
        const log = vi.fn();
        const usage = watcher({ log });

        await beats(usage, MINUTE);
        read.mockRejectedValueOnce(new Error("no list"));
        await beats(usage, 2 * MINUTE);

        expect(log).toHaveBeenCalledTimes(1);
        expect(usage.history.spans.map(({ from, to }) => to - from)).toStrictEqual([1.5 * MINUTE, MINUTE]);
    });
});
