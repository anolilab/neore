/**
 * What a messenger reply's model is sent after `/new`: the context builder itself (`fetchContextWithPrompt`) run with the
 * arguments `runHeadlessAgent` gives it for a messenger reply (the prompt is already a saved row, so the run names neither
 * a prompt nor a prompt id), against a thread made the way a messenger makes one.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { fetchContextWithPrompt } from "../agent/client/search";
import schema from "../schema";
import { findOrCreateMessengerThread, resetMessengerChat, saveMessengerMessage } from "./functions";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

// The answer the reset schedules is no concern of this test: what the model is sent afterwards is.
vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/shard-scheduler")>()), runAfterOnShard: async () => "job" };
});

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-user";
const CHAT = "telegram:77";

let harness: Harness;
let threadId: string;
let connectionId: string;

/** `/new` from the paired contact. */
const reset = async (): Promise<unknown> =>
    await run(
        async (ctx) =>
            await ctx.runMutation(resetMessengerChat, {
                answer: { platform: "telegram", platformChatId: "77" },
                clientId: "m1",
                connectionId,
                externalThreadId: CHAT,
                platformUserId: "4242",
                receivedAt: Date.now(),
                userId: OWNER,
            }),
    );

beforeAll(async () => {
    registerModule(registry, "agent_agent_switch", await import("../agent/agent-switch"));
    registerModule(registry, "agent_branches", await import("../agent/branches"));
    registerModule(registry, "agent_context_reset_read", await import("../agent/context-reset-read"));
    registerModule(registry, "agent_files", await import("../agent/files"));
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_thread_summaries", await import("../agent/thread-summaries"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
});

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body);

const userSays = async (text: string): Promise<void> => {
    await run(async (ctx) => await ctx.runMutation(saveMessengerMessage, { text, threadId, userId: OWNER }));
};

const botSays = async (order: number, text: string): Promise<void> => {
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: { content: [{ text, type: "text" }], role: "assistant" },
                order,
                status: "success",
                stepOrder: 1,
                threadId,
                tool: false,
                userId: OWNER,
            }),
    );
};

/** The model messages a messenger reply is sent, as `runHeadlessAgent` asks for them: no prompt, no prompt id. */
const sentToTheModel = async (): Promise<string[]> =>
    await run(async (ctx) => {
        const action = {
            runMutation: async (ref: never, args: never) => await ctx.runMutation(ref, args),
            runQuery: async (ref: never, args: never) => await ctx.runQuery(ref, args),
        };
        const { messages } = await fetchContextWithPrompt(
            action as never,
            {} as never,
            {
                contextOptions: {},
                messages: undefined,
                prompt: undefined,
                promptMessageId: undefined,
                threadId,
                userId: OWNER,
            } as never,
        );

        return messages.map((message: any) =>
            typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text ?? "").join(""),
        );
    });

beforeEach(async () => {
    harness = lunoraTest(schema as never);

    connectionId = await run(
        async (ctx) =>
            await ctx.db.insert("messengerConnections", {
                connectedAt: 1,
                platform: "telegram",
                platformChatId: "77",
                platformUserId: "4242",
                status: "active",
                userId: OWNER,
            }),
    );

    ({ threadId } = await run(
        async (ctx) =>
            await ctx.runMutation(findOrCreateMessengerThread, {
                externalThreadId: CHAT,
                messengerConnectionId: connectionId,
                source: "telegram",
                userId: OWNER,
            }),
    ));
    await userSays("first question");
    await botSays(0, "first answer");
});

afterEach(() => {
    harness.close();
});

describe("what a messenger reply's model reads after /new", () => {
    it("reads the whole chat before a reset", async () => {
        await userSays("second question");

        expect(await sentToTheModel()).toStrictEqual(["first question", "first answer", "second question"]);
    });

    it("reads nothing from before the reset, only the message that came after it", async () => {
        expect(await reset()).toBe("reset");

        await userSays("second question");

        expect(await sentToTheModel()).toStrictEqual(["second question"]);
    });

    it("reads the turns after a reset again as the chat goes on, and still none from before it", async () => {
        await reset();
        await userSays("second question");
        await botSays(3, "second answer");
        await userSays("third question");

        expect(await sentToTheModel()).toStrictEqual(["second question", "second answer", "third question"]);
    });
});
