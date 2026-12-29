/**
 * The bot computer's sandbox options, against a fake E2B. A resumed computer
 * must carry the lifetime cap, or E2B's 300 s default kills it on the next quiet
 * spell; a new one must pause at its cap rather than be killed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { getOrCreateBotComputer, getOrCreateSandbox } from "./sandbox-node";

const { connectSandbox, createSandbox, killSandbox } = vi.hoisted(() => {
    return {
        connectSandbox: vi.fn(async (_id: string, _options: unknown) => {
            return { sandboxId: "sbx-resumed" };
        }),
        createSandbox: vi.fn(async (_options: unknown) => {
            return { sandboxId: "sbx-new" };
        }),
        killSandbox: vi.fn(async (_id: string, _options: unknown) => true),
    };
});

vi.mock("e2b", () => {
    return {
        Sandbox: { connect: connectSandbox, create: createSandbox, kill: killSandbox },
        SandboxNotFoundError: class SandboxNotFoundError extends Error {},
    };
});
vi.mock("../../env", () => {
    return { E2B_API_KEY: "test-key" };
});

const LIFETIME_MS = 60 * 60_000;

/** A context whose claim answers `claim`, and that records every mutation it is asked to run. */
const fakeContext = (claim: { created: boolean; sandboxId?: string; status: string }, activated = true) => {
    const runMutation = vi.fn(async (ref: unknown) => {
        if (ref === internal.sandbox.functions.claimBotComputer) {
            return { ...claim, sessionId: "session-1" };
        }

        if (ref === internal.sandbox.functions.activateBotComputer) {
            return activated;
        }

        return null;
    });

    return {
        runMutation,
        scheduler: { runAfter: vi.fn(async () => "fn-1") },
    };
};

beforeEach(() => {
    createSandbox.mockClear();
    connectSandbox.mockClear();
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("getOrCreateBotComputer sandbox options", () => {
    it("creates a new computer that pauses at its lifetime cap instead of being killed", async () => {
        const context = fakeContext({ created: true, status: "starting" });

        await getOrCreateBotComputer(context, "user-1", "bot-1" as never);

        expect(createSandbox).toHaveBeenCalledWith({
            apiKey: "test-key",
            lifecycle: { autoResume: false, onTimeout: "pause" },
            timeoutMs: LIFETIME_MS,
        });
    });

    it("resumes a paused computer with the lifetime cap, not E2B's 300 s default", async () => {
        const context = fakeContext({ created: false, sandboxId: "sbx-old", status: "paused" });

        await getOrCreateBotComputer(context, "user-1", "bot-1" as never);

        expect(connectSandbox).toHaveBeenCalledWith("sbx-old", { apiKey: "test-key", requestTimeoutMs: 20_000, timeoutMs: LIFETIME_MS });
        expect(createSandbox).not.toHaveBeenCalled();
    });
});

describe("getOrCreateBotComputer when the claim was retired", () => {
    it("kills the new sandbox and refuses, so no second computer keeps running", async () => {
        createSandbox.mockResolvedValueOnce({ sandboxId: "sbx-extra" } as never);

        const context = fakeContext({ created: true, status: "starting" }, false);

        await expect(getOrCreateBotComputer(context, "user-1", "bot-1" as never)).rejects.toThrow("retired while it was starting");
        expect(killSandbox).toHaveBeenCalledWith("sbx-extra", expect.objectContaining({ apiKey: "test-key" }));
    });
});

describe("a bot chat's sandbox", () => {
    it("notes the use of the bot's shared computer before it opens it, so a chat reading back another's words is marked", async () => {
        const order: string[] = [];
        const context = fakeContext({ created: true, status: "starting" });
        const runMutation = context.runMutation.getMockImplementation()!;

        context.runMutation.mockImplementation(async (ref: unknown) => {
            order.push(ref === internal.bots.computers.noteBotComputerUse ? "note" : "other");

            return await runMutation(ref);
        });

        const runQuery = vi.fn(async (ref: unknown) => {
            if (ref === internal.agent.threads.getThreadInternal) {
                return { botId: "bot-1" };
            }

            return ref === internal.bots.functions.getBotForRun ? { computerEnabled: true } : null;
        });

        await getOrCreateSandbox({ ...context, runQuery }, "user-1", "thread-1" as never);

        expect(context.runMutation).toHaveBeenCalledWith(internal.bots.computers.noteBotComputerUse, {
            botId: "bot-1",
            threadId: "thread-1",
            userId: "user-1",
        });
        expect(order[0]).toBe("note");
        expect(createSandbox).toHaveBeenCalled();
    });
});
