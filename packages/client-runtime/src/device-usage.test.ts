import { describe, expect, it, vi } from "vitest";

// eslint-disable-next-line import/no-relative-packages -- the one file that ties what a computer signs to what a page reads
import answers from "../../device-core/tests/common/usage_answers.json";
import type { UsageCalls } from "./device-usage";
import { remoteUsage, UsageUnansweredError } from "./device-usage";

const callsWith = (answer: UsageCalls["answer"], more: Partial<UsageCalls> = {}) => {
    return {
        answer: vi.fn<UsageCalls["answer"]>(answer),
        ask: vi.fn<UsageCalls["ask"]>(async () => {
            return { callId: "c1" };
        }),
        drop: vi.fn<UsageCalls["drop"]>(async () => null),
        stop: vi.fn<UsageCalls["stop"]>(async () => {
            return { callId: "c2" };
        }),
        ...more,
    };
};
const noPause = async () => {};
const failureOf = async (read: Promise<unknown>): Promise<unknown> => {
    try {
        await read;
    } catch (error) {
        return error instanceof UsageUnansweredError ? error.failure : error;
    }

    return undefined;
};

/** The answers are what a computer signs (`packages/device-core/src/acp_usage.rs`). */
describe(remoteUsage, () => {
    it("waits for the answer of its own question, reads it and drops it", async () => {
        const looks = [null, null, { answer: JSON.stringify(answers.now) }];
        const calls = callsWith(async () => looks.shift() ?? null);

        await expect(remoteUsage(calls, noPause).readNow()).resolves.toStrictEqual(answers.now);
        expect(calls.ask).toHaveBeenCalledExactlyOnceWith("now");
        expect(calls.answer).toHaveBeenCalledTimes(3);
        expect(calls.answer).toHaveBeenLastCalledWith("c1");
        expect(calls.drop).toHaveBeenCalledExactlyOnceWith("c1");
    });

    it("reads a period, and what became of a stop", async () => {
        await expect(
            remoteUsage(
                callsWith(async () => {
                    return { answer: JSON.stringify(answers.past) };
                }),
                noPause,
            ).readPast("day"),
        ).resolves.toStrictEqual(answers.past);

        const calls = callsWith(async () => {
            return { answer: JSON.stringify(answers.stop) };
        });

        await expect(remoteUsage(calls, noPause).stop({ force: true, sessionId: "s-left" })).resolves.toBe("ended");
        expect(calls.stop).toHaveBeenCalledExactlyOnceWith({ force: true, sessionId: "s-left" });
        expect(calls.drop).toHaveBeenCalledExactlyOnceWith("c2");
    });

    it("says why there are no figures", async () => {
        const refusedWith = (code: string) =>
            callsWith(async () => null, {
                ask: vi.fn<UsageCalls["ask"]>().mockRejectedValue(Object.assign(new Error("no"), { data: { code } })),
            });

        await expect(
            failureOf(
                remoteUsage(
                    callsWith(async () => {
                        return { problem: "unreachable" };
                    }),
                    noPause,
                ).readNow(),
            ),
        ).resolves.toBe("unreachable");
        await expect(
            failureOf(
                remoteUsage(
                    callsWith(async () => null),
                    noPause,
                ).readNow(),
            ),
        ).resolves.toBe("unreachable");
        await expect(
            failureOf(
                remoteUsage(
                    callsWith(async () => {
                        return { problem: "refused" };
                    }),
                    noPause,
                ).readNow(),
            ),
        ).resolves.toBe("refused");
        await expect(failureOf(remoteUsage(refusedWith("DEVICE_OUTDATED"), noPause).readNow())).resolves.toBe("outdated");
        await expect(failureOf(remoteUsage(refusedWith("DEVICE_OFFLINE"), noPause).readNow())).resolves.toBe("unreachable");
        await expect(failureOf(remoteUsage(refusedWith("DEVICE_BUSY"), noPause).readNow())).resolves.toBeInstanceOf(Error);
    });

    it("names no program in an error about an answer it cannot read", async () => {
        const odd = JSON.stringify({ ...answers.now, app: "secret-program" });
        const calls = callsWith(async () => {
            return { answer: odd };
        });

        await expect(remoteUsage(calls, noPause).readNow()).rejects.toThrow(new UsageUnansweredError("refused"));
        expect(calls.drop).toHaveBeenCalledTimes(1);
        await expect(
            failureOf(
                remoteUsage(
                    callsWith(async () => {
                        return { answer: odd.slice(0, 40) };
                    }),
                    noPause,
                ).readNow(),
            ),
        ).resolves.toBe("refused");
    });
});
