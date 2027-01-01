// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProcessIdentity } from "./spent";
import type { StopOutcome, StopProcess } from "./stop";
import { stopLeftovers } from "./stop";

const process = (pid: number, started = 1): ProcessIdentity => {
    return { pid, started };
};

describe(stopLeftovers, () => {
    let left: Map<string, ProcessIdentity[]>;
    const stop = vi.fn<StopProcess>();

    const run = async (request: { force: boolean; sessionId?: string }): Promise<StopOutcome> => {
        const answer = stopLeftovers({ leftovers: async () => left }, stop, request);

        await vi.advanceTimersByTimeAsync(6000);

        return await answer;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        left = new Map([
            ["one", [process(1000), process(1001)]],
            ["two", [process(2000)]],
        ]);
        stop.mockReset();
        // A program that ends when it is asked.
        stop.mockImplementation(({ pid }) => {
            left = new Map(Array.from(left, ([id, processes]) => [id, processes.filter((one) => one.pid !== pid)]));

            return "signalled";
        });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("ends what the named session left and nothing of another", async () => {
        await expect(run({ force: false, sessionId: "one" })).resolves.toBe("ended");

        expect(stop.mock.calls).toStrictEqual([
            [process(1000), false],
            [process(1001), false],
        ]);
    });

    it("ends what all of them left when none is named", async () => {
        await expect(run({ force: false })).resolves.toBe("ended");

        expect(stop).toHaveBeenCalledTimes(3);
    });

    it("signals nothing for a session that left nothing, also when it is one that runs or that nobody knows", async () => {
        await expect(run({ force: true, sessionId: "live" })).resolves.toBe("gone");

        expect(stop).not.toHaveBeenCalled();
    });

    it("says after five seconds that a program still runs, and forces it only when told to", async () => {
        stop.mockImplementation(() => "signalled");

        await expect(run({ force: false, sessionId: "two" })).resolves.toBe("running");

        await run({ force: true, sessionId: "two" });

        expect(stop.mock.calls.map(([, force]) => force)).toStrictEqual([false, true]);
    });

    it("takes a program that got the pid of one that ended for another one", async () => {
        stop.mockImplementation(({ pid }) => {
            left = new Map([["two", [process(pid, 2)]]]);

            return "signalled";
        });

        await expect(run({ force: false, sessionId: "two" })).resolves.toBe("ended");
        expect(stop).toHaveBeenCalledTimes(1);
    });

    it("says that the system does not allow it", async () => {
        stop.mockReturnValue("refused");

        await expect(run({ force: false, sessionId: "two" })).resolves.toBe("refused");
    });
});
