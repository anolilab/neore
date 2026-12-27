/** The daily limits as the Usage page shows them: what is used, of how much, and when it comes back. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRatelimit, DAY } from "../lib/rate-limiter";
import schema from "../schema";
import { getMessageRateLimit } from "./functions";

const setup = async (user: object) => {
    const t = lunoraTest(schema, {});
    const userId: string = await t.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 1, email: "ada@example.com", emailVerified: true, name: "Ada", updatedAt: 1, ...user }),
    );

    return {
        charge: async (key: string, count: number) => await t.run(async (ctx: any) => await createRatelimit(key, ctx.db).limit(userId, { count })),
        read: async (now: number) => (await t.withIdentity({ ...user, userId } as never).query(getMessageRateLimit as never, { now } as never)) as any,
    };
};

afterEach(() => {
    vi.useRealTimers();
});

describe("getMessageRateLimit", () => {
    it("says when a used limit resets, and names no time for one not used yet", async () => {
        const now = Date.UTC(2026, 11, 1, 12, 0, 0);

        vi.useFakeTimers({ now, toFake: ["Date"] });

        const { charge, read } = await setup({});

        await charge("chat/dailyText:free", 3);

        const { image, text } = await read(now);

        expect(text).toMatchObject({ capacity: 20, remaining: 17 });
        // The daily window ends at the next UTC midnight.
        expect(text.resetsAt).toBe(Date.UTC(2026, 11, 2));
        expect(image).toStrictEqual({ capacity: 5, remaining: 5 });
    });

    it("is whole again once the window has passed", async () => {
        const { charge, read } = await setup({});

        await charge("chat/dailyText:free", 20);

        expect(await read(Date.now() + 2 * DAY)).toMatchObject({ text: { capacity: 20, remaining: 20 } });
    });

    it("gives a guest the ten messages the limiter allows", async () => {
        const { charge, read } = await setup({ isAnonymous: true });

        await charge("chat/dailyText:anonymous", 1);

        expect(await read(Date.now())).toMatchObject({ text: { capacity: 10, remaining: 9 }, tier: "anonymous" });
    });
});
