/**
 * The runs panel's query, run as a signed-in caller with row-level security on: one-shot runs of the
 * thread and the runs its children started, never a worker's, a stranger's or a locked chat's.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { listThreadSubAgentRuns } from "./functions";
import schema from "../schema";

const OWNER = "user-owner";
const STRANGER = "user-stranger";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

let harness: ReturnType<typeof lunoraTest>;
let leadId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);

const newThread = async (userId: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await run(async (context) => await context.db.insert("threads", { status: "active", title: "t", userId, ...extra }));

/** A run row as admission would leave it, without charging anything. */
const addRun = async (parentThreadId: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (context) =>
            await context.db.insert("subAgentRuns", {
                createdAt: Date.now(),
                depth: 1,
                parentThreadId,
                status: "running",
                task: "Look into it",
                updatedAt: Date.now(),
                userId: OWNER,
                ...extra,
            }),
    );

const list = async (userId = OWNER, threadId = leadId): Promise<any[]> => await as(userId).query(listThreadSubAgentRuns as never, { threadId } as never);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    leadId = await newThread(OWNER, { title: "Lead" });
});

afterEach(() => {
    harness.close();
});

describe("listThreadSubAgentRuns", () => {
    it("lists the one-shot runs of the thread, named for the child thread or the task", async () => {
        const child = await newThread(OWNER, { title: "Read the docs" });
        const runId = await addRun(leadId, { childThreadId: child, createdAt: 2 });

        await addRun(leadId, { createdAt: 1, status: "queued", task: "Queued task\nsecond line" });

        expect(await list()).toMatchObject([
            { childThreadId: child, name: "Read the docs", runId, state: "running" },
            { childThreadId: null, name: "Queued task", state: "queued" },
        ]);
    });

    it("names a run that has no child by its task, cut before an emoji rather than through it", async () => {
        // The 80th unit of the first line is the first half of a pair.
        await addRun(leadId, { status: "queued", task: `${"x".repeat(79)}😀 and more` });

        expect(await list()).toMatchObject([{ name: "x".repeat(79) }]);
    });

    it("leaves out a worker's runs", async () => {
        const worker = await newThread(OWNER, { title: "Worker" });

        await addRun(leadId, { childThreadId: worker, mode: "worker" });

        expect(await list()).toStrictEqual([]);
    });

    it("adds the runs a child started, with the child as their parent", async () => {
        const child = await newThread(OWNER, { title: "Child" });
        const grandchild = await newThread(OWNER, { title: "Grandchild" });

        await addRun(leadId, { childThreadId: child, createdAt: 2 });
        await addRun(child, { childThreadId: grandchild, createdAt: 3, depth: 2 });

        expect(await list()).toMatchObject([
            { depth: 1, parentThreadId: leadId },
            { depth: 2, name: "Grandchild", parentThreadId: child },
        ]);
    });

    it("keeps an older run that is still waiting ahead of newer finished ones when the list is cut", async () => {
        const waiting = await addRun(leadId, { createdAt: 1, status: "awaiting" });

        for (let at = 10; at < 35; at += 1) {
            await addRun(leadId, { createdAt: at, status: "succeeded" });
        }

        const runs = await list();

        expect(runs).toHaveLength(20);
        expect(runs[0]).toMatchObject({ runId: waiting, state: "awaiting" });
    });

    it("still lists a finished one-shot run when a worker has many newer runs under the same thread", async () => {
        const worker = await newThread(OWNER, { title: "Worker" });
        const oneShot = await addRun(leadId, { createdAt: 1, status: "succeeded" });

        for (let at = 10; at < 22; at += 1) {
            await addRun(leadId, { childThreadId: worker, createdAt: at, mode: "worker", status: "succeeded" });
        }

        expect(await list()).toMatchObject([{ runId: oneShot }]);
    });

    it("shows nothing to a stranger, and none of another user's rows to the owner", async () => {
        await addRun(leadId);
        await addRun(leadId, { userId: STRANGER });

        expect(await list(STRANGER)).toStrictEqual([]);
        expect(await list()).toHaveLength(1);
    });

    it("shows nothing for a locked thread", async () => {
        await addRun(leadId);
        await run(async (context) => await context.db.patch("threads", leadId, { lockedAt: Date.now() }));

        expect(await list()).toStrictEqual([]);
    });

    it("names a run by the first line of its task that has text, not a blank first line", async () => {
        await addRun(leadId, { status: "queued", task: "\n  Check the build\nthen report" });

        expect(await list()).toMatchObject([{ childThreadId: null, name: "Check the build" }]);
    });

    it("names a run by its task when the child thread's title was saved blank", async () => {
        const child = await newThread(OWNER, { title: " ".repeat(3) });

        await addRun(leadId, { childThreadId: child, task: "Check the build\nthen report" });

        expect(await list()).toMatchObject([{ childThreadId: child, name: "Check the build" }]);
    });

    it("shows a nameless live run for a child chat in the trash, and leaves out a finished one", async () => {
        const locked = await newThread(OWNER, { deleted: true, lockedAt: Date.now(), title: "Secret" });
        const open = await newThread(OWNER, { deleted: true, title: "Gone" });
        const kept = await addRun(leadId, { createdAt: 1, status: "queued", task: "No thread yet" });
        const live = await addRun(leadId, { childThreadId: locked, createdAt: 3, task: "Private task text" });

        await addRun(leadId, { childThreadId: open, createdAt: 2, status: "succeeded", task: "Other task" });

        const runs = await list();

        // Live first: the nameless run, with no link and none of the locked chat's task, then the run that has no thread yet.
        expect(runs).toMatchObject([
            { childThreadId: null, name: "", runId: live, state: "running" },
            { childThreadId: null, name: "No thread yet", runId: kept },
        ]);
        expect(JSON.stringify(runs)).not.toContain("Private task text");
    });

    it("shows nothing for a chat in the trash", async () => {
        await addRun(leadId);
        await run(async (context) => await context.db.patch("threads", leadId, { deleted: true }));

        expect(await list()).toStrictEqual([]);
    });

    it("hides a locked child's title and does not read its own runs", async () => {
        const child = await newThread(OWNER, { title: "Secret plan" });
        const grandchild = await newThread(OWNER, { title: "Hidden" });

        await addRun(leadId, { childThreadId: child });
        await addRun(child, { childThreadId: grandchild, depth: 2 });
        await run(async (context) => await context.db.patch("threads", child, { lockedAt: Date.now() }));

        expect(await list()).toMatchObject([{ name: "Locked chat" }]);
        expect(await list()).toHaveLength(1);
    });
});
