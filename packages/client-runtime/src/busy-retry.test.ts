import { describe, expect, it } from "vitest";

import { BUSY_RETRY_DELAYS_MS, deleteWhileBusy, retryWhileBusy } from "./busy-retry";

const BUSY = Object.assign(new Error("A title is being generated for this chat. Try again in a moment."), { code: "CONFLICT", data: { code: "BUSY" } });
const isBusy = (error: unknown): boolean => (error as { data?: { code?: string } }).data?.code === "BUSY";

const fakeSleep = () => {
    const slept: number[] = [];

    return {
        sleep: async (ms: number) => {
            slept.push(ms);
        },
        slept,
    };
};

describe("the waits", () => {
    it("add up to about the bound a request takes to be answered", () => {
        const total = BUSY_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);

        expect(total).toBeGreaterThanOrEqual(15_000);
        expect(total).toBeLessThanOrEqual(20_000);
        expect(BUSY_RETRY_DELAYS_MS).toEqual(BUSY_RETRY_DELAYS_MS.toSorted((a, b) => a - b));
    });
});

describe("retryWhileBusy", () => {
    it("asks again after a busy refusal, with a longer wait each time, and answers once it goes through", async () => {
        const { sleep, slept } = fakeSleep();
        let calls = 0;

        const answer = await retryWhileBusy(
            async () => {
                calls += 1;

                if (calls < 3) {
                    throw BUSY;
                }

                return "deleted";
            },
            isBusy,
            { sleep },
        );

        expect(answer).toBe("deleted");
        expect(calls).toBe(3);
        expect(slept).toEqual(BUSY_RETRY_DELAYS_MS.slice(0, 2));
    });

    it("throws the refusal once the waits are used up", async () => {
        const { sleep, slept } = fakeSleep();
        let calls = 0;

        await expect(
            retryWhileBusy(
                async () => {
                    calls += 1;

                    throw BUSY;
                },
                isBusy,
                { sleep },
            ),
        ).rejects.toBe(BUSY);
        expect(calls).toBe(BUSY_RETRY_DELAYS_MS.length + 1);
        expect(slept).toEqual([...BUSY_RETRY_DELAYS_MS]);
    });

    it("does not ask again after a refusal for another reason", async () => {
        const { sleep, slept } = fakeSleep();
        const other = Object.assign(new Error("locked"), { code: "FORBIDDEN" });
        let calls = 0;

        await expect(
            retryWhileBusy(
                async () => {
                    calls += 1;

                    throw other;
                },
                isBusy,
                { sleep },
            ),
        ).rejects.toBe(other);
        expect(calls).toBe(1);
        expect(slept).toEqual([]);
    });

    it("stops at once when cancelled during a wait, and asks no more", async () => {
        const controller = new AbortController();
        let calls = 0;

        await expect(
            retryWhileBusy(
                async () => {
                    calls += 1;

                    throw BUSY;
                },
                isBusy,
                {
                    signal: controller.signal,
                    sleep: async () => {
                        controller.abort();
                    },
                },
            ),
        ).rejects.toBe(BUSY);
        expect(calls).toBe(1);
    });

    it("waits for real time, and a cancel ends the wait early", async () => {
        const controller = new AbortController();
        let calls = 0;
        const started = Date.now();
        const result = retryWhileBusy(
            async () => {
                calls += 1;

                throw BUSY;
            },
            isBusy,
            { delaysMs: [60_000], signal: controller.signal },
        );

        setTimeout(() => controller.abort(), 20);

        await expect(result).rejects.toBe(BUSY);
        expect(calls).toBe(1);
        expect(Date.now() - started).toBeLessThan(5000);
    });
});

describe("deleteWhileBusy", () => {
    it("asks again only for the chats left out for being busy, and not for one left out for another reason", async () => {
        const { sleep, slept } = fakeSleep();
        const asked: string[][] = [];
        const busyRounds = [["b"], []];

        const { answers, busyIds } = await deleteWhileBusy(
            async (ids) => {
                asked.push(ids);

                const busy = busyRounds.shift() ?? [];

                // "z" is not the person's: left out by the server without a reason a retry could lift.
                return { busyIds: busy, deletedIds: ids.filter((id) => id !== "z" && !busy.includes(id)) };
            },
            ["a", "b", "z"],
            { sleep },
        );

        expect(asked).toEqual([["a", "b", "z"], ["b"]]);
        expect(answers.flatMap((answer) => answer.deletedIds)).toEqual(["a", "b"]);
        expect(busyIds).toEqual([]);
        expect(slept).toEqual([BUSY_RETRY_DELAYS_MS[0]]);
    });

    it("names the chats still busy at the bound", async () => {
        const { sleep, slept } = fakeSleep();
        let calls = 0;

        const { busyIds } = await deleteWhileBusy(
            async (ids) => {
                calls += 1;

                return { busyIds: ids.filter((id) => id === "b"), deletedIds: ids.filter((id) => id !== "b") };
            },
            ["a", "b"],
            { sleep },
        );

        expect(busyIds).toEqual(["b"]);
        expect(calls).toBe(BUSY_RETRY_DELAYS_MS.length + 1);
        expect(slept).toEqual([...BUSY_RETRY_DELAYS_MS]);
    });

    it("asks once when nothing is busy, and an answer from an older server (no busy list) is taken as it is", async () => {
        const { sleep, slept } = fakeSleep();
        let calls = 0;

        const { busyIds } = await deleteWhileBusy(
            async (ids) => {
                calls += 1;

                return { deletedIds: ids };
            },
            ["a"],
            { sleep },
        );

        expect(busyIds).toEqual([]);
        expect(calls).toBe(1);
        expect(slept).toEqual([]);
    });
});
