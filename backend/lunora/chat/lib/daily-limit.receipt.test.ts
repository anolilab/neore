/** A daily charge hands back what it took (key, count, window), so a caller that may have to give it back never re-derives the key. */
import { describe, expect, it, vi } from "vitest";

import { chargeDailyLimit, dailyLimitKeyOf, dailyLimitTierOf } from "./daily-limit";

const context = (answer: Record<string, unknown>) => ({ runMutation: vi.fn(async () => answer) }) as never;

describe("chargeDailyLimit's receipt", () => {
    it("names the key the units came from, the count and the window", async () => {
        const user = { _id: "u1", isAnonymous: false, plan: "free", role: "user" } as never;
        const result = await chargeDailyLimit(context({ ok: true, windowStart: 1234 }), user, "Image", 2);

        expect(result).toEqual({
            ok: true,
            receipt: { count: 2, key: dailyLimitKeyOf("Image", dailyLimitTierOf(user)), windowStart: 1234 },
            windowStart: 1234,
        });
    });

    it("has none for a platform admin, who is not charged", async () => {
        const result = await chargeDailyLimit(context({ ok: true }), { _id: "u1", isAnonymous: false, plan: "free", role: "admin" } as never, "Image", 2);

        expect(result).toEqual({ ok: true });
    });

    it("has none when the limiter took no window (nothing to give back)", async () => {
        const result = await chargeDailyLimit(context({ ok: true }), { _id: "u1", isAnonymous: false, plan: "free", role: "user" } as never, "Image", 1);

        expect(result).toEqual({ ok: true });
    });
});
