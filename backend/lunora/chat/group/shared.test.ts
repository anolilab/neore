/** `threadSharedPrivately`: which shares make a group chat the owner's own to keep. */
import type { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { harnessWithSqlite } from "../../../test/better-auth-dates";
import schema from "../../schema";
import { threadSharedPrivately } from "./shared";

const NOW = new Date("2026-06-01T12:00:00Z").getTime();
const OWNER = "owner-a";

let harness: ReturnType<typeof lunoraTest>;

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);
const newThread = async (extra: Record<string, unknown> = {}): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "Panel", updatedAt: 1, userId: OWNER, ...extra }));
const grant = async (threadId: string, extra: Record<string, unknown> = {}) =>
    await run(
        async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: NOW, grantedBy: OWNER, permission: "read", threadId, userId: "guest", ...extra }),
    );
const orgShare = async (threadId: string, shareId: string) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("threadShares", { organizationId: "org", orgPermission: "read", orgSharedAt: NOW, ownerId: OWNER, shareId, threadId }),
    );
const sharedPrivately = async (threadId: string): Promise<boolean> => await run(async (ctx) => await threadSharedPrivately(ctx, threadId as never));

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    ({ harness } = harnessWithSqlite(schema));
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("threadSharedPrivately", () => {
    it("counts a live grant, and not one a removal has negated", async () => {
        const live = await newThread();
        const revoked = await newThread();

        await grant(live, { revision: 3 });
        await grant(revoked, { revision: -3 });

        expect(await sharedPrivately(live)).toBe(true);
        expect(await sharedPrivately(revoked)).toBe(false);
    });

    it("counts an organization share only while it is the thread's current one", async () => {
        const current = await newThread({ orgSharedWith: "org", orgShareId: "2.current" });
        const stale = await newThread({ orgSharedWith: "org", orgShareId: "9.new" });
        const unmarked = await newThread({ orgSharedWith: "org" });

        await orgShare(current, "2.current");
        await orgShare(stale, "1.old");
        await orgShare(unmarked, "3.other");

        expect(await sharedPrivately(current)).toBe(true);
        expect(await sharedPrivately(stale)).toBe(false);
        expect(await sharedPrivately(unmarked)).toBe(false);
    });

    it("reads the thread only when the caller did not pass it", async () => {
        const threadId = await newThread({ orgSharedWith: "org", orgShareId: "2.current" });
        const reads = async (loaded?: unknown): Promise<number> =>
            await run(async (ctx) => {
                let count = 0;
                const db = new Proxy(ctx.db, {
                    get: (target, key) => {
                        if (key !== "get") {
                            return Reflect.get(target, key);
                        }

                        return (...args: unknown[]) => {
                            count += 1;

                            return (target.get as (...inner: unknown[]) => unknown)(...args);
                        };
                    },
                });

                await threadSharedPrivately({ db } as never, threadId as never, loaded as never);

                return count;
            });
        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        expect(await reads()).toBe(1);
        expect(await reads(thread)).toBe(0);
    });
});
