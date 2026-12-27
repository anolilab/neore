/**
 * A coding agent's patch, read apart from the page: what `withoutPatches` leaves out of `getThreadUIMessages` and names, and who
 * `getAgentPatch` gives it to (the chat's owner only).
 */
import { describe, expect, it, vi } from "vitest";

import { lunoraTest } from "@lunora/testing";

import schema from "../schema";
import { getAgentPatch } from "./agent-patch";
import { getThreadUIMessages } from "./functions";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const OWNER = "user-owner";
const READER = "user-reader";
const STRANGER = "user-stranger";
const FILES = [{ added: 1, path: "src/a.ts", removed: 1 }];
const PATCH = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old words\n+new words\n";

/** Seeds a chat whose agent's reply is two rows, the second with the changes; returns the ids the reads need. */
const seed = async (context: any, { patch = PATCH as unknown, thread = {} } = {}) => {
    const threadId = await context.db.insert("threads", { model: "m", status: "active", title: "t", userId: OWNER, ...thread });
    const row = { order: 0, status: "success", threadId, tool: false, userId: OWNER };
    const promptId = await context.db.insert("messages", { ...row, message: { content: "Fix it.", role: "user" }, stepOrder: 0, text: "Fix it." });

    await context.db.insert("messages", { ...row, message: { content: "I start.", role: "assistant" }, stepOrder: 1, text: "I start." });

    const replyId = await context.db.insert("messages", {
        ...row,
        message: { content: "Done.", role: "assistant" },
        providerMetadata: { neore: { hostChanges: { files: FILES, ...(patch !== null && { patch }) } } },
        stepOrder: 2,
        text: "Done.",
    });

    return { promptId, replyId, threadId };
};

const start = async (options?: Parameters<typeof seed>[1]) => {
    const harness = lunoraTest(schema as never);
    const ids = await harness.run((context: any) => seed(context, options));

    return {
        ...ids,
        harness,
        page: async (userId: string, flags: Record<string, unknown> = {}): Promise<any[]> => {
            const answer: any = await harness
                .withIdentity({ userId })
                .query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 10 }, threadId: ids.threadId, ...flags } as never);

            return answer.page;
        },
        patch: async (userId: string, messageId: string = ids.replyId, threadId: string = ids.threadId): Promise<unknown> =>
            await harness.withIdentity({ userId }).query(getAgentPatch as never, { messageId, threadId } as never),
    };
};

const replyOf = (page: any[]) => page.find((message) => message.role === "assistant");

describe("a page of messages with a coding agent's changes", () => {
    it("carries the patch as it always did when nothing is asked: the web and older phone builds read it there", async () => {
        const { page } = await start();

        expect(replyOf(await page(OWNER)).hostChanges).toStrictEqual({ files: FILES, patch: PATCH });
        expect(await page(OWNER, { withoutPatches: false })).toStrictEqual(await page(OWNER));
    });

    it("answers an argument it does not know as if it was not there, which a newer phone build relies on", async () => {
        const { page } = await start();

        expect(await page(OWNER, { notKnownYet: true })).toStrictEqual(await page(OWNER));
        // The arguments are checked here: a known one of the wrong type is refused.
        await expect(page(OWNER, { withoutPatches: "yes" })).rejects.toThrow("withoutPatches");
    });

    it("leaves only the patch out when asked, and names the row that holds it", async () => {
        const { page, patch, replyId } = await start();
        const whole = await page(OWNER);
        const light = await page(OWNER, { withoutPatches: true });

        // The reply on screen starts with another row than the one with the changes.
        expect(replyOf(light).id).not.toBe(replyId);
        expect(light).toStrictEqual(
            whole.map((message) => (message.role === "assistant" ? { ...message, hostChanges: { files: FILES, patchRowId: replyId } } : message)),
        );
        expect(JSON.stringify(light)).not.toContain("new words");
        expect(await patch(OWNER, replyOf(light).hostChanges.patchRowId)).toStrictEqual({ patch: PATCH });
    });

    it.each([
        ["was too large to keep", { tooLarge: true }, { files: FILES, patch: { tooLarge: true } }],
        ["was never sent", null, { files: FILES }],
    ])("names no row for a patch that %s", async (_name, stored, shown) => {
        const { page } = await start({ patch: stored });

        expect(replyOf(await page(OWNER, { withoutPatches: true })).hostChanges).toStrictEqual(shown);
    });

    it("shows a public link's reader no changes, with the flag or without", async () => {
        const { page } = await start({ thread: { isPublic: true } });

        expect(JSON.stringify(await page(STRANGER))).not.toContain("src/a.ts");
        expect(await page(STRANGER, { withoutPatches: true })).toStrictEqual(await page(STRANGER));
    });
});

describe("getAgentPatch access", () => {
    it("refuses another person", async () => {
        const { patch } = await start();

        await expect(patch(STRANGER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it.each(["read", "admin"])("refuses a person the chat is shared with (%s)", async (permission) => {
        const { harness, patch, threadId } = await start();

        await harness.run(async (context: any) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission, threadId, userId: READER });
        });

        await expect(patch(READER)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("refuses the reader of a public link, and anyone who is not signed in, as a guest link's visitor is", async () => {
        const { harness, patch, replyId, threadId } = await start({ thread: { isPublic: true } });

        await expect(patch(STRANGER)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        await expect(harness.query(getAgentPatch as never, { messageId: replyId, threadId } as never)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("refuses the owner of a locked chat without an unlock proof", async () => {
        const { patch } = await start({ thread: { lockedAt: Date.now() } });

        await expect(patch(OWNER)).rejects.toMatchObject({ code: "FORBIDDEN", message: "This chat is locked." });
    });

    it.each([
        ["in the trash", { deleted: true }],
        ["being deleted for good", { deletingAt: 1 }],
    ])("finds no chat that is %s", async (_name, thread) => {
        const { patch } = await start({ thread });

        await expect(patch(OWNER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("finds nothing once the chat or the reply is gone", async () => {
        const { harness, patch, replyId, threadId } = await start();

        await harness.run(async (context: any) => {
            await context.db.delete("messages", replyId);
        });
        await expect(patch(OWNER)).rejects.toMatchObject({ code: "NOT_FOUND" });

        await harness.run(async (context: any) => {
            await context.db.delete("threads", threadId);
        });
        await expect(patch(OWNER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("refuses a row of another chat the owner also holds", async () => {
        const { harness, patch, replyId } = await start();
        const other = await harness.run((context: any) => seed(context));

        await expect(patch(OWNER, replyId, other.threadId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("answers without a patch for a prompt, and for a reply that kept none", async () => {
        const { patch, promptId } = await start({ patch: { tooLarge: true } });

        expect(await patch(OWNER, promptId)).toStrictEqual({});
        expect(await patch(OWNER)).toStrictEqual({});
    });
});
