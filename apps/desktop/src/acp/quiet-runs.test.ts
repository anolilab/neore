import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { QuietRun } from "./quiet-runs";
import { QuietRuns } from "./quiet-runs";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 30, 12);

/** Agents of runs, by how many minutes ago each was last heard of. */
const setup = (minutes: Record<string, number>) => {
    const agents = new Map(Object.entries(minutes).map(([sessionId, ago]) => [sessionId, NOW - ago * MINUTE]));
    const atWork = new Set<string>();
    const rest = vi.fn(async ({ sessionId }: QuietRun) => agents.delete(sessionId));
    const quiet = new QuietRuns({
        programs: { hasNew: async (sessionId) => atWork.has(sessionId) },
        rest,
        runs: () =>
            Array.from(agents, ([sessionId, since]) => {
                return { pids: [1], sessionId, since };
            }),
    });

    return { agents, atWork, ended: () => rest.mock.calls.map(([{ sessionId }]) => sessionId), quiet, rest };
};

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("the quiet agents of runs", () => {
    it("end after an hour, and not before", async () => {
        const { ended, quiet } = setup({ early: 59, long: 90, there: 60 });

        await quiet.endQuiet();
        expect(ended()).toEqual(["long", "there"]);
    });

    it("are not quiet while a program they left runs, nor for an hour after it was last seen", async () => {
        const { atWork, ended, quiet } = setup({ a: 90 });

        atWork.add("a");
        await quiet.endQuiet();
        atWork.clear();
        vi.setSystemTime(NOW + 59 * MINUTE);
        await quiet.endQuiet();
        expect(ended()).toEqual([]);
        vi.setSystemTime(NOW + 60 * MINUTE);
        await quiet.endQuiet();
        expect(ended()).toEqual(["a"]);
    });

    it("are looked at every five minutes", async () => {
        const { ended, quiet } = setup({ a: 57 });

        quiet.start();
        await vi.advanceTimersByTimeAsync(4 * MINUTE);
        expect(ended()).toEqual([]);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(ended()).toEqual(["a"]);
    });

    it("make room: the longest quiet one goes, of those that were for ten minutes, and one for each that waits", async () => {
        const { agents, ended, quiet } = setup({ a: 12, b: 30, c: 9, d: 20 });
        const isFull = (left: number) => () => agents.size > left;

        // Two starts at once.
        await Promise.all([quiet.makeRoom(isFull(3)), quiet.makeRoom(isFull(2))]);
        expect(ended()).toEqual(["b", "d"]);

        await quiet.makeRoom(isFull(2));
        expect(ended()).toEqual(["b", "d"]);

        // The rest is not quiet for long enough.
        await quiet.makeRoom(isFull(0));
        expect(ended()).toEqual(["b", "d", "a"]);
    });

    it("take the next one when the first was heard of meanwhile, and a failure stops no start", async () => {
        const { agents, ended, quiet, rest } = setup({ a: 40, b: 30 });

        rest.mockResolvedValueOnce(false);
        await quiet.makeRoom(() => agents.size > 1);
        expect(ended()).toEqual(["a", "b"]);

        rest.mockRejectedValueOnce(new Error("no"));
        await expect(quiet.makeRoom(() => true)).resolves.toBeUndefined();
    });
});
