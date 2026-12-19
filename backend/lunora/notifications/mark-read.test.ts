import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { markReadByKeyPrefix } from "./mark-read";

const USER = "user-a";
const OTHER = "user-b";
const NOW = 5000;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const insert = async (fields: Record<string, unknown>) =>
    await harness.run(
        async (ctx: any) => await ctx.db.insert("notifications", { createdAt: 1, title: "Chat", type: "tool_approval", userId: USER, ...fields }),
    );

const readAtOf = async (id: unknown) => {
    const found = await harness.run(async (ctx: any) => await ctx.db.get("notifications", id));

    return found?.readAt as number | undefined;
};

const mark = async (userId: string, prefix: string) => await harness.run(async (ctx: any) => await markReadByKeyPrefix(ctx, userId, prefix, NOW));

describe("markReadByKeyPrefix", () => {
    it("reads the user's unread rows under the prefix and nothing else", async () => {
        const first = await insert({ dedupeKey: "host_permission:s1:1" });
        const second = await insert({ dedupeKey: "host_permission:s1:9" });
        const otherStream = await insert({ dedupeKey: "host_permission:s2:1" });
        const longerStream = await insert({ dedupeKey: "host_permission:s10:1" });
        const unrelated = await insert({ dedupeKey: "tool_approval:abc" });
        const noKey = await insert({});
        const foreign = await insert({ dedupeKey: "host_permission:s1:2", userId: OTHER });

        expect(await mark(USER, "host_permission:s1:")).toBe(2);

        expect(await readAtOf(first)).toBe(NOW);
        expect(await readAtOf(second)).toBe(NOW);

        for (const untouched of [otherStream, longerStream, unrelated, noKey, foreign]) {
            expect(await readAtOf(untouched)).toBeUndefined();
        }
    });

    it("keeps the time a row was already read at", async () => {
        const already = await insert({ dedupeKey: "host_permission:s1:1", readAt: 7 });

        expect(await mark(USER, "host_permission:s1:")).toBe(0);
        expect(await readAtOf(already)).toBe(7);
    });

    it("answers 0 and fails nothing when there is nothing to mark, or the read fails", async () => {
        expect(await mark(USER, "host_permission:none:")).toBe(0);
        expect(await markReadByKeyPrefix({ db: undefined } as never, USER, "host_permission:s1:", NOW)).toBe(0);
    });
});
