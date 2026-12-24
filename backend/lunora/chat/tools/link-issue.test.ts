/** `linkIssue` writes to the run owner's chat only in a turn the owner started, with the owner there. */
import { describe, expect, it, vi } from "vitest";

import type { ToolCtx } from "../../agent/client/create-tool";
import { wrapTools } from "../../agent/client/create-tool";
import { resolveToolPermission, toolPermissionKey } from "../lib/tool-permissions";
import { linkIssueTool } from "./link-issue";

describe("linkIssue", () => {
    it("runs without asking, but never in a run nobody is at, whatever the person allowed", () => {
        const descriptor = { key: toolPermissionKey("builtin", "linkIssue"), source: "builtin" as const };

        expect(resolveToolPermission(descriptor, undefined, {})).toBe("auto");
        expect(resolveToolPermission(descriptor, { [descriptor.key]: "auto" }, { headless: true })).toBe("off");
    });

    it.each([
        ["a collaborator or guest started", { startedBy: "user-2" }],
        ["an admin started as the owner", { runTurn: { impersonated: true, promptMessageId: "prompt-1", systemContext: [] }, startedBy: "user-1" }],
    ])("writes nothing in a turn %s", async (_case, turn) => {
        const runMutation = vi.fn();
        const context = { runMutation, threadId: "thread-1", userId: "user-1", ...turn } as unknown as ToolCtx;
        const tool = wrapTools(context, { linkIssue: linkIssueTool }).linkIssue!;
        const output = await (tool.execute as (this: unknown, input: unknown, options: unknown) => Promise<unknown>).call(
            tool,
            { url: "https://github.com/octo/hello/issues/1" },
            { messages: [], toolCallId: "call-1" },
        );

        expect(output).toMatchObject({ status: "not_allowed" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});
