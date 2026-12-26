/** How the sign-ins of a suspended account end (`account-access.ts`), against the real schema. What a directory's closing ends is in `scim/scim.test.ts`. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import schema from "../schema";
import { endSignInsOfSuspendedAccount } from "./account-access";

const { enqueued } = vi.hoisted(() => {
    return { enqueued: [] as Record<string, unknown>[] };
});

vi.mock("../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/job-queue")>()),
        enqueueJob: vi.fn(async (_ref: unknown, args: Record<string, unknown>) => {
            enqueued.push(args);
        }),
    };
});

let harness: ReturnType<typeof lunoraTest>;
let OWNER: string;

const insert = async (table: string, row: Record<string, unknown>) =>
    String(await harness.run(async (ctx: any) => await ctx.db.insert(table as never, row as never)));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    OWNER = await insert("user", { createdAt: 0, email: "o@example.com", emailVerified: true, name: "O", updatedAt: 0 });
});

afterEach(() => {
    harness.close();
});

describe("the sign-ins of a suspended account", () => {
    const PAGE = 10;
    const signIns = async (userId: string) =>
        await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.session.findMany({ where: { userId } });

            return page.length;
        });
    /** Runs the job; whether it asked for another run. */
    const stop = async (): Promise<boolean> => {
        enqueued.length = 0;
        await harness.run(async (ctx: any) => await ctx.runMutation(endSignInsOfSuspendedAccount, { userId: OWNER }));

        return enqueued.length > 0;
    };
    const signIn = async (userId: string, count: number) => {
        for (let index = 0; index < count; index += 1) {
            await insert("session", { createdAt: 1, expiresAt: 9_999_999_999_999, token: `${userId}-${String(index)}`, updatedAt: 1, userId });
        }
    };

    beforeEach(async () => {
        await signIn(OWNER, 2 * PAGE + 5);
        await signIn("someone-else", 1);
        await harness.run(async (ctx: any) => await ctx.db.patch("user", OWNER, { banned: true }));
    });

    it("end a page a run until none is left, and no other person's do", async () => {
        const left: number[] = [];

        while (await stop()) {
            left.push(await signIns(OWNER));
        }

        expect(left).toStrictEqual([PAGE + 5, 5, 0]);
        await expect(signIns("someone-else")).resolves.toBe(1);
    });

    it("cost one run a bounded number of database statements", async () => {
        await warmGlobalDb(harness);

        const { cost } = await measureDb(stop);

        // The account, the directory's rows for it and the page, then read, delete and history row for each session of it, however many more there are.
        expect(cost.global).toBe(3 + 3 * PAGE);
    });

    it("stay from the moment the suspension is lifted", async () => {
        await stop();
        await harness.run(async (ctx: any) => await ctx.db.patch("user", OWNER, { banned: false }));

        await expect(stop()).resolves.toBe(false);
        await expect(signIns(OWNER)).resolves.toBe(PAGE + 5);
    });
});
