/** What the agents of one message changed, side by side: from what each reply recorded, for its owner alone, and never more than is read in one go. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn } from "../../test/signed-in";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const { default: schema } = await import("../schema");
const { getRunChanges } = await import("./run-changes");

type Row = Record<string, any>;

const RUN = "11111111-2222-4333-8444-555555555555";
const PATCH = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-one\n+two\n";
const FILE = { added: 1, path: "src/a.ts", removed: 1 };

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;
let deviceId: string;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;
const insert = async (table: string, fields: Row): Promise<string> => await run(async (ctx) => (await ctx.db.insert(table, fields)) as string);
const insertUser = async (): Promise<string> =>
    await insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 });

const chat = async (agentLabel: string, fields: Row = {}, session: Row = {}): Promise<string> => {
    const threadId = await insert("threads", { runner: "host", status: "running", title: agentLabel, userId: ownerId, ...fields });

    await insert("acpSessions", {
        agentKey: agentLabel,
        agentLabel,
        deviceId,
        fanOutId: RUN,
        folderId: "f1",
        folderLabel: "f1",
        hostSessionId: threadId,
        status: "idle",
        threadId,
        updatedAt: 1,
        userId: ownerId,
        ...session,
    });

    return threadId;
};
const say = async (threadId: string, order: number, hostChanges?: unknown, fields: Row = {}): Promise<string> =>
    await insert("messages", {
        message: { content: "done", role: "assistant" },
        order,
        status: "success",
        stepOrder: 0,
        threadId,
        tool: false,
        userId: ownerId,
        ...(hostChanges !== undefined && { providerMetadata: { neore: { hostChanges } } }),
        ...fields,
    });
const changesFrom = async (threadId: string, userId = ownerId): Promise<Row[]> =>
    (await signedIn(harness, userId).query(getRunChanges as never, { threadId } as never)) as Row[];

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
    deviceId = await insert("devices", { createdAt: 0, name: "Laptop", platform: "linux", updatedAt: 0, userId: ownerId });
});

afterEach(() => {
    harness.close();
});

describe("what the agents of one message changed", () => {
    it("is what each reply recorded, oldest first, the same from each chat, and carries no patch", async () => {
        const first = await chat("claude");
        const second = await chat("codex", { status: "archived" }, { retire: { at: 1, keptThreadId: first, state: "removed" }, worktreeState: "removed" });
        const one = await say(first, 1, { files: [FILE], patch: PATCH });

        await say(first, 2);

        const two = await say(first, 3, { files: [FILE, { ...FILE, path: "b.ts" }], patch: { tooLarge: true } });

        const seen = await changesFrom(first);

        expect(seen).toStrictEqual([
            {
                agentLabel: "claude",
                threadId: first,
                turns: [
                    { files: [FILE], hasPatch: true, messageId: one },
                    { files: [FILE, { ...FILE, path: "b.ts" }], hasPatch: false, messageId: two },
                ],
            },
            { agentLabel: "codex", threadId: second, turns: [] },
        ]);
        await expect(changesFrom(second)).resolves.toStrictEqual(seen);
    });

    it("passes on that a file was diffed from its recorded states", async () => {
        const threadId = await chat("claude");
        const id = await say(threadId, 1, { files: [{ ...FILE, extra: "dropped", recorded: true }], patch: PATCH });
        const [seen] = await changesFrom(threadId);

        expect(seen?.turns).toStrictEqual([{ files: [{ ...FILE, recorded: true }], hasPatch: true, messageId: id }]);
    });

    it("is of the branch the person sees", async () => {
        const threadId = await chat("claude");
        const prompt = await say(threadId, 1, undefined, { message: { content: "go", role: "user" } });

        await say(threadId, 2, { files: [{ ...FILE, path: "old.ts" }] }, { parentMessageId: prompt });

        const shown = await say(threadId, 3, { files: [FILE] }, { parentMessageId: prompt });

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: shown }));

        const [seen] = await changesFrom(threadId);

        expect(seen?.turns).toStrictEqual([{ files: [FILE], hasPatch: false, messageId: shown }]);
    });

    it("says nothing of a locked chat but that it is locked", async () => {
        const first = await chat("claude");
        const locked = await chat("codex", { lockedAt: 1 });

        await say(locked, 1, { files: [FILE], patch: PATCH });

        const [, seen] = await changesFrom(first);

        expect(seen).toStrictEqual({ agentLabel: "codex", isLocked: true, threadId: locked, turns: [] });
    });

    it("reads no more than it may, and says that there is more", async () => {
        const threadId = await chat("claude");
        const files = Array.from({ length: 200 }, (_unused, index) => {
            return { ...FILE, path: `${String(index)}.ts` };
        });

        for (let order = 1; order <= 11; order += 1) {
            await say(threadId, order, { files });
        }

        const [seen] = await changesFrom(threadId);

        expect(seen?.hasOlder).toBe(true);
        expect(seen?.turns).toHaveLength(10);
    });

    it("is given to nobody else, and not for a chat that was started alone", async () => {
        const threadId = await chat("claude");
        const alone = await chat("codex", {}, { fanOutId: undefined });

        await say(threadId, 1, { files: [FILE] });

        await expect(changesFrom(threadId, await insertUser())).resolves.toStrictEqual([]);
        await expect(changesFrom(alone)).resolves.toStrictEqual([]);
        await expect(harness.query(getRunChanges as never, { threadId } as never)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });
});
