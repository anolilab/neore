import type { ToolSet } from "ai";
import { describe, expect, it, vi } from "vitest";

import { createRunSteering } from "./agent-run";
import { isRefusedWhenLatched, latchTools, type RunLatch } from "./run-latch";

const OPTIONS = { toolCallId: "call" };

interface Built {
    execute: (input: unknown, options: unknown) => unknown;
    needsApproval: (input: unknown, options: unknown) => Promise<boolean>;
}

const latched = (tool: object, latch: RunLatch, name = "probe"): Built => latchTools({ [name]: tool } as unknown as ToolSet, latch)[name] as unknown as Built;

describe(latchTools, () => {
    it.each([
        ["an auto tool", undefined, false],
        ["a tool that asks", true, true],
        ["a lapsed or quick-checked allow", async () => false, false],
    ])("leaves %s as built until the latch closes, then asks", async (_case, needsApproval, before) => {
        const latch = { teammate: false };
        const tool = latched({ execute: () => "ok", ...(needsApproval !== undefined && { needsApproval }) }, latch);

        await expect(tool.needsApproval({}, OPTIONS)).resolves.toBe(before);

        latch.teammate = true;

        await expect(tool.needsApproval({}, OPTIONS)).resolves.toBe(true);
    });

    it("still runs the read of a tool that looks before it asks, as an asking one", async () => {
        const look = vi.fn(async () => {
            throw new Error("page gone");
        });
        const tool = latched({ looksBeforeAsk: true, needsApproval: look }, { teammate: true });

        await expect(tool.needsApproval({ selector: "a" }, OPTIONS)).resolves.toBe(true);
        expect(look).toHaveBeenCalledWith({ selector: "a" }, { asking: true, toolCallId: "call" });
    });

    it("keeps each tool's own this, which carries its context", async () => {
        const tool = latched(
            {
                execute(this: { ctx: string }) {
                    return this.ctx;
                },
            },
            { teammate: true },
        );

        expect(tool.execute.call({ ...tool, ctx: "mine" }, {}, OPTIONS)).toBe("mine");
    });

    it.each([
        "delegateToSubAgent",
        "messageWorker",
        "delegateToCodingAgent",
        "keepChatAfterMerge",
        "linkIssue",
        "updateProject",
        "waitForPerson",
        "requestSecret",
        "saveSecretAsProviderKey",
        "setMcpServerSecret",
        "signInWithSavedLogin",
        "arrangeChats",
        "createAgent",
        "listChats",
        "scheduleFollowUp",
        "searchMemory",
        "remember",
        "editPullRequest",
        "mergePullRequest",
        "watchPullRequest",
    ])("refuses %s outright once latched, without asking", async (name) => {
        const execute = vi.fn(() => "ran");
        const latch = { teammate: false };
        const tool = latched({ execute, needsApproval: true }, latch, name);

        expect(tool.execute({}, OPTIONS)).toBe("ran");

        latch.teammate = true;

        await expect(tool.needsApproval({}, OPTIONS)).resolves.toBe(false);
        expect(() => tool.execute({}, OPTIONS)).toThrow("holds a message from another person");
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not refuse an ordinary tool", () => {
        expect(isRefusedWhenLatched("webSearch")).toBe(false);
    });
});

describe("a run that takes a teammate's message", () => {
    const delivery = { messageId: "row", parts: [{ sentAt: 1, text: "from a teammate" }], teammate: true, text: "from a teammate" };
    const run = { runEpoch: 2, streamId: "stream", threadId: "thread", userId: "owner" };

    it("closes the latch, keeps the text out of what is mined and still counts the delivery", async () => {
        const latch = { teammate: false };
        const runMutation = vi.fn(async () => delivery);
        const steering = createRunSteering({ runMutation } as never, { ...run, latch, takesTeammates: true });

        await steering.takeSteer({ pendingMessageId: "pending" });

        expect(latch.teammate).toBe(true);
        expect(steering.delivered()).toBe(true);
        expect(steering.steered()).toStrictEqual([]);
        expect(runMutation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ teammate: { runEpoch: 2 } }));
    });

    it.each([
        ["the stream says it took one", async () => true, true],
        [
            "the stream cannot be read",
            async () => {
                throw new Error("busy");
            },
            true,
        ],
        ["the stream says it took none", async () => false, false],
    ])("after a lost answer, follows what %s", async (_case, read, closed) => {
        const latch = { teammate: false };
        const steering = createRunSteering(
            {
                runMutation: vi.fn(async () => {
                    throw new Error("answer lost");
                }),
                runQuery: vi.fn(read),
            } as never,
            { ...run, latch, takesTeammates: true },
        );

        await expect(steering.takeSteer({ pendingMessageId: "pending" })).resolves.toBeNull();
        expect(latch.teammate).toBe(closed);
    });

    it("offers no teammate take for a run that was not declared open", async () => {
        const runMutation = vi.fn(async () => null);

        await createRunSteering({ runMutation } as never, { ...run, latch: { teammate: false } }).takeSteer({ pendingMessageId: "pending" });

        expect(runMutation).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ teammate: expect.anything() }));
        expect(runMutation).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ latched: expect.anything() }));
    });

    it("tells a delivery that the run is already latched, open or not", async () => {
        const runMutation = vi.fn(async () => null);

        await createRunSteering({ runMutation } as never, { ...run, latch: { teammate: true } }).takeSteer({ pendingMessageId: "pending" });

        expect(runMutation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ latched: true }));
    });
});
