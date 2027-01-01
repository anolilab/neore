/**
 * A heartbeat of the workflow editor's presence: a session that moves to another workflow moves rooms, only a workflow the
 * caller owns is a room they may beat in, and one beat costs the database what it must (`test/db-cost.ts` counts it).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import schema from "../schema";
import { heartbeat } from "./presence";

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const NOW = 1_900_000_000_000;
const SESSION = "editor-tab-1";

let harness: ReturnType<typeof lunoraTest>;

const seedPerson = async (name: string): Promise<{ sessionId: string; userId: string }> =>
    await harness.run(async (ctx: any) => {
        const userId = (await ctx.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name, updatedAt: 0 })) as string;
        const sessionId = (await ctx.db.insert("session", {
            createdAt: 0,
            expiresAt: NOW + 60_000,
            token: `token-${name}`,
            updatedAt: 0,
            userId,
        })) as string;

        return { sessionId, userId };
    });

const seedWorkflow = async (userId: string, projectType = "workflow"): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            (await ctx.db.insert("projects", {
                createdAt: NOW,
                projectType,
                title: "Graph",
                updatedAt: NOW,
                userId,
                workflowContent: { edges: [], nodes: [] },
            })) as string,
    );

const beat = async (person: { sessionId: string; userId: string }, projectId: string): Promise<any> =>
    await harness.withIdentity(person as never).mutation(heartbeat as never, { cursorPosition: { x: 1, y: 2 }, projectId, sessionId: SESSION } as never);

/** Other tabs of the same person, beating now. */
const fillRoom = async (projectId: string, userId: string, count: number): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (let index = 0; index < count; index += 1) {
            await ctx.db.insert("workflowPresence", {
                cursorPosition: null,
                lastHeartbeat: NOW,
                projectId,
                sessionId: `other-tab-${String(index)}`,
                userColor: "#ef4444",
                userId,
                userName: "ada",
                viewportCenter: null,
            });
        }
    });
};

const presenceRows = async (): Promise<{ projectId: string; sessionId: string; userId: string }[]> =>
    await harness.run(async (ctx: any) => await ctx.db.query("workflowPresence").collect());

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("heartbeat", () => {
    it("moves the session's row to another workflow of the caller's", async () => {
        const ada = await seedPerson("ada");
        const first = await seedWorkflow(ada.userId);
        const second = await seedWorkflow(ada.userId);

        await expect(beat(ada, first)).resolves.toStrictEqual({ status: "created" });
        await expect(beat(ada, second)).resolves.toStrictEqual({ status: "updated" });

        expect(await presenceRows()).toMatchObject([{ projectId: second, userId: ada.userId }]);
    });

    it("refuses a move into a full workflow, and leaves the row where it was", async () => {
        const ada = await seedPerson("ada");
        const first = await seedWorkflow(ada.userId);
        const full = await seedWorkflow(ada.userId);

        await beat(ada, first);
        await fillRoom(full, ada.userId, 20);

        await expect(beat(ada, full)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
        const rows = await presenceRows();

        expect(rows.filter((row) => row.sessionId === SESSION)).toMatchObject([{ projectId: first }]);
    });

    it("keeps a session that is already in a full workflow", async () => {
        const ada = await seedPerson("ada");
        const workflow = await seedWorkflow(ada.userId);

        await beat(ada, workflow);
        await fillRoom(workflow, ada.userId, 19);

        await expect(beat(ada, workflow)).resolves.toStrictEqual({ status: "updated" });
    });

    it("refuses a workflow that is not the caller's, and leaves the row where it was", async () => {
        const ada = await seedPerson("ada");
        const bob = await seedPerson("bob");
        const own = await seedWorkflow(ada.userId);
        const foreign = await seedWorkflow(bob.userId);
        const notAWorkflow = await seedWorkflow(ada.userId, "chat");

        await beat(ada, own);

        await expect(beat(ada, foreign)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(beat(ada, notAWorkflow)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await presenceRows()).toMatchObject([{ projectId: own, userId: ada.userId }]);
    });

    it("reads the user, the session and the workflow once each from D1", async () => {
        const ada = await seedPerson("ada");
        const workflow = await seedWorkflow(ada.userId);

        await beat(ada, workflow);
        await warmGlobalDb(harness);

        const { cost } = await measureDb(async () => await beat(ada, workflow));

        expect(cost.global).toBe(3);
        expect(cost.byTable).toStrictEqual({ "(get probe)": 2, "(none)": 1, projects: 1, session: 1, user: 1, workflowPresence: 2 });
    });
});
