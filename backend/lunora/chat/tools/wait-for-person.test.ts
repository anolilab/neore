/** `waitForPerson` alerts the owner only in a turn the owner started, with the owner there. */
import { describe, expect, it, vi } from "vitest";

import type { ToolCtx } from "../../agent/client/create-tool";
import { wrapTools } from "../../agent/client/create-tool";
import { resolveToolPermission, toolPermissionKey } from "../lib/tool-permissions";
import { waitForPersonTool } from "./wait-for-person";

const call = async (turn: Record<string, unknown>, status = "marked") => {
    const runMutation = vi.fn(async () => {
        return { status };
    });
    const tool = wrapTools({ runMutation, threadId: "thread-1", userId: "user-1", ...turn } as unknown as ToolCtx, {
        waitForPerson: waitForPersonTool,
    }).waitForPerson!;
    const output = await (tool.execute as (this: unknown, input: unknown, options: unknown) => Promise<unknown>).call(
        tool,
        { waiting: true },
        { messages: [], toolCallId: "call-1" },
    );

    return { output, runMutation };
};

describe("waitForPerson", () => {
    it("runs without asking, but never in a run nobody is at", () => {
        const descriptor = { key: toolPermissionKey("builtin", "waitForPerson"), source: "builtin" as const };

        expect(resolveToolPermission(descriptor, undefined, {})).toBe("auto");
        // A supervised chat asks for tools that act; this one only calls the person.
        expect(resolveToolPermission(descriptor, undefined, { threadMode: "supervised" })).toBe("auto");
        expect(resolveToolPermission(descriptor, { [descriptor.key]: "auto" }, { headless: true })).toBe("off");
    });

    it("marks the run's own chat, and says what came of it", async () => {
        const { output, runMutation } = await call({ startedBy: "user-1" });

        expect(runMutation).toHaveBeenCalledWith(expect.anything(), { threadId: "thread-1", userId: "user-1", waiting: true });
        expect(output).toMatchObject({ message: expect.stringContaining("they were told"), status: "marked" });
    });

    it.each([
        ["a collaborator or guest started", { startedBy: "user-2" }],
        ["an admin started as the owner", { runTurn: { impersonated: true, promptMessageId: "prompt-1", systemContext: [] }, startedBy: "user-1" }],
    ])("tells nobody in a turn %s", async (_case, turn) => {
        const { output, runMutation } = await call(turn);

        expect(output).toMatchObject({ status: "not_allowed" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});
