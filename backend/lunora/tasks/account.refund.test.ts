/**
 * Refunding a round (`account.ts`): one unit back to each named limit, and only while the window the charge came from is still current,
 * since the limiter's refund names no window and would otherwise credit a later one.
 */
import { describe, expect, it, vi } from "vitest";

const { charged, refunded, resets } = vi.hoisted(() => {
    return { charged: [] as string[], refunded: [] as string[], resets: { queue: [] as number[] } };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        createRatelimit: (key: string) => {
            return {
                getRemaining: async () => {
                    return { remaining: 5, reset: resets.queue.shift() ?? (key.startsWith("chat/") ? 5000 : 7000) };
                },
                limit: async () => {
                    charged.push(key);

                    return { ok: true };
                },
                refund: async () => {
                    refunded.push(key);
                },
            };
        },
    };
});

const { chargeRefundableRound, refundRoundKeys, roundWindowEnds } = await import("./account");

const KEYS = ["chat/dailyText:free", "tasks/dailyRuns:free"];
const CTX = { db: {} } as never;

describe("refundRoundKeys", () => {
    it("refunds a limit whose charged window is still current", async () => {
        refunded.length = 0;
        await refundRoundKeys(CTX, "u", KEYS, [9000, 9000], 1000);

        expect(refunded).toEqual(KEYS);
    });

    it("does not credit a window that ended after the charge, for the limits whose window ended only", async () => {
        refunded.length = 0;
        // After a rollover the first limit's window is gone (ended at 500), the second's is still current: only it is refunded.
        await refundRoundKeys(CTX, "u", KEYS, [500, 9000], 1000);

        expect(refunded).toEqual(["tasks/dailyRuns:free"]);
    });

    it("refunds as before when the window ends are not known", async () => {
        refunded.length = 0;
        await refundRoundKeys(CTX, "u", KEYS);

        expect(refunded).toEqual(KEYS);
    });
});

describe("roundWindowEnds", () => {
    it("reads the end of each limit's current window, in the order of the keys", async () => {
        expect(await roundWindowEnds(CTX, "u", KEYS)).toEqual([5000, 7000]);
    });
});

describe("chargeRefundableRound", () => {
    const ACCOUNT = { isAdmin: false, isAnonymous: false, isClosed: false, tier: "free" } as const;

    it("names the keys it charged and the window each was in, reading it before the charge as well as after", async () => {
        charged.length = 0;
        // Each key is read for the allowance between the two window reads; a rollover after the charge shows in the second read only.
        resets.queue = [1000, 2000, 5000, 7000, 9000, 9500];

        const result = await chargeRefundableRound({ db: {} } as never, "u", ACCOUNT);

        expect(charged).toEqual(KEYS);
        expect(result).toEqual({ keys: KEYS, windowEnds: [1000, 2000] });
    });

    it("charges nothing for an admin, who has no limits", async () => {
        charged.length = 0;

        await expect(chargeRefundableRound({ db: {} } as never, "u", { ...ACCOUNT, isAdmin: true })).resolves.toEqual({ keys: [], windowEnds: [] });
        expect(charged).toEqual([]);
    });
});
