/** `listChats` and `arrangeChats` act only in a turn the owner started, with the owner there; an arrangement always shows its card first. */
import { describe, expect, it, vi } from "vitest";

import type { ToolCtx } from "../../agent/client/create-tool";
import { wrapTools } from "../../agent/client/create-tool";
import { APPROVED_IN_THE_CHAT } from "../lib/approved-in-the-chat";
import { isAlwaysAllowRefused, resolveToolPermission, toolPermissionKey } from "../lib/tool-permissions";
import { arrangeChatsTool, listChatsTool } from "./arrange-chats";

vi.mock("../../lib/shard-context", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../../lib/shard-context")>()), servesUser: () => true };
});

const MOVES = { moves: [{ chatIds: ["c1"], move: "archive" }] };

const call = async (name: "arrangeChats" | "listChats", input: unknown, turn: Record<string, unknown>) => {
    const reach = vi.fn(async () => {
        return { chats: [], collections: [], createdCollectionIds: [], moved: 1, refused: [], status: "arranged", truncated: false };
    });
    const ctx = { runMutation: reach, runQuery: reach, threadId: "thread-1", userId: "user-1", ...turn } as unknown as ToolCtx;
    const tool = wrapTools(ctx, { arrangeChats: arrangeChatsTool, listChats: listChatsTool })[name]!;
    const output = await (tool.execute as (this: unknown, input: unknown, options: unknown) => Promise<unknown>).call(tool, input, {
        messages: [],
        toolCallId: "call-1",
    });

    return { output, reach };
};

const mode = (name: string, options = {}) => resolveToolPermission({ key: toolPermissionKey("builtin", name), source: "builtin" }, undefined, options);

describe("the sidebar tools", () => {
    it("read without asking, ask before they move anything, and exist only where a person is", () => {
        expect(mode("listChats")).toBe("auto");
        expect(mode("arrangeChats")).toBe("ask");
        expect(mode("listChats", { headless: true })).toBe("off");
        expect(mode("arrangeChats", { headless: true })).toBe("off");
        // The card names the chats every time: nothing allows a later call ahead.
        expect(isAlwaysAllowRefused("builtin:arrangeChats")).toBe(true);
        // The lock screen cannot show which chats it is about.
        expect(APPROVED_IN_THE_CHAT.has("arrangeChats")).toBe(true);
    });

    it("ask for an arrangement whatever the chat's mode or an earlier allow says", async () => {
        const { arrangeChats } = wrapTools({ threadId: "thread-1", userId: "user-1" } as unknown as ToolCtx, { arrangeChats: arrangeChatsTool });
        const { needsApproval } = arrangeChats as { needsApproval: (this: unknown, input: unknown, options: unknown) => unknown };

        expect(await needsApproval.call(arrangeChats, MOVES, { messages: [], toolCallId: "call-1" })).toBe(true);
    });

    it("act for the run's own chat and owner, never for ones the model names", async () => {
        const { reach } = await call("arrangeChats", MOVES, { startedBy: "user-1" });

        expect(reach).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...MOVES, threadId: "thread-1", userId: "user-1" });
    });

    it.each([
        ["marks the run's chat", true],
        ["marks nothing", false],
    ])("lists chats and %s when a listed title may be another person's words or not, keeping that from the model", async (_label, othersTitles) => {
        const listing = { chats: [{ id: "c1", lastActivityAt: 1, title: "Renamed" }], collections: [], truncated: false };
        const runQuery = vi.fn(async () => (othersTitles ? { ...listing, othersTitles: true } : listing));
        const runMutation = vi.fn(async () => null);
        const ctx = { runMutation, runQuery, startedBy: "user-1", threadId: "thread-1", userId: "user-1" } as unknown as ToolCtx;
        const { listChats } = wrapTools(ctx, { listChats: listChatsTool });
        const output = await (listChats!.execute as (this: unknown, input: unknown, options: unknown) => Promise<unknown>).call(
            listChats,
            {},
            { messages: [], toolCallId: "call-1" },
        );

        expect(output).toStrictEqual(listing);
        expect(runMutation.mock.calls).toStrictEqual(othersTitles ? [[expect.anything(), { threadId: "thread-1", userId: "user-1" }]] : []);
    });

    it.each([
        ["a collaborator started", { startedBy: "user-2" }],
        ["an admin started as the owner", { runTurn: { impersonated: true, promptMessageId: "prompt-1", systemContext: [] }, startedBy: "user-1" }],
        ["nobody is at", { headless: true }],
    ])("reach nothing in a turn %s", async (_label, turn) => {
        const listed = await call("listChats", {}, turn);
        const arranged = await call("arrangeChats", MOVES, turn);

        expect(listed.reach).not.toHaveBeenCalled();
        expect(listed.output).toMatchObject({ chats: [], unavailable: "not_private" });
        expect(arranged.reach).not.toHaveBeenCalled();
        expect(arranged.output).toMatchObject({ moved: 0, status: "refused" });
    });
});
