/** `keepChatAfterMerge` changes the run owner's chat only in a turn the owner started, with the owner there. */
import { describe, expect, it, vi } from "vitest";

import type { ToolCtx } from "../../agent/client/create-tool";
import { wrapTools } from "../../agent/client/create-tool";
import { resolveToolPermission, toolPermissionKey } from "../lib/tool-permissions";
import { keepChatAfterMergeTool } from "./keep-chat-after-merge";

const call = async (turn: Record<string, unknown>) => {
    const runMutation = vi.fn(async () => {
        return { status: "saved" };
    });
    const context = { runMutation, threadId: "thread-1", userId: "user-1", ...turn } as unknown as ToolCtx;
    const tool = wrapTools(context, { keepChatAfterMerge: keepChatAfterMergeTool }).keepChatAfterMerge!;
    const output = await (tool.execute as (this: unknown, input: unknown, options: unknown) => Promise<unknown>).call(
        tool,
        { keep: true },
        { messages: [], toolCallId: "call-1" },
    );

    return { output, runMutation };
};

describe("keepChatAfterMerge", () => {
    it("runs without asking, but never in a run nobody is at, whatever the person allowed", () => {
        const descriptor = { key: toolPermissionKey("builtin", "keepChatAfterMerge"), source: "builtin" as const };

        expect(resolveToolPermission(descriptor, undefined, {})).toBe("auto");
        expect(resolveToolPermission(descriptor, { [descriptor.key]: "auto" }, { headless: true })).toBe("off");
    });

    it("marks the run's own chat in the owner's turn", async () => {
        const { output, runMutation } = await call({ startedBy: "user-1" });

        expect(output).toStrictEqual({ status: "saved" });
        expect(runMutation).toHaveBeenCalledWith(expect.anything(), { keep: true, threadId: "thread-1", userId: "user-1" });
    });

    it.each([
        ["a collaborator or guest started", { startedBy: "user-2" }],
        ["an admin started as the owner", { runTurn: { impersonated: true, promptMessageId: "prompt-1", systemContext: [] }, startedBy: "user-1" }],
    ])("changes nothing in a turn %s", async (_case, turn) => {
        const { output, runMutation } = await call(turn);

        expect(output).toMatchObject({ status: "not_allowed" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});
