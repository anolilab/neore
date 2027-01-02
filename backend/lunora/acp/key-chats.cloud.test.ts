/** What becomes of a key's prompts in a CLOUD chat (`outsideAgentTextPart`, which names no key) once that chat goes on with an agent on a computer. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CAN_LOAD_AND_FORK, CODEX, GEMINI, MODEL, OFFERS, type Row, state } from "../../test/key-chat-fixtures";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.internalMock(await importOriginal());
});

const { keyChatFixtures } = await import("../../test/key-chat-fixtures");
const {
    agent,
    answered,
    asksAlways,
    callsOf,
    dividersOf,
    envelopeOf,
    firstCall,
    internally,
    messageOf,
    newestSession,
    patch,
    patchNewest,
    report,
    reset,
    rows,
    run,
    settle,
    switchTo,
    typed,
} = await keyChatFixtures();
const { saveEditedSiblingHandler } = await import("../agent/branches");
const { addMessagesHandler, cloneMessageBatch } = await import("../agent/messages");
const { insertThread, insertThreadRelationship } = await import("../agent/table-writes");
const { processConversationBatch } = await import("../chat-import/steps");
const { saveCopy } = await import("../chat/copy-shared-chat");
const { appWrittenTextPart, outsideAgentTextPart } = await import("../chat/lib/attached-text");
const { patchRow } = await import("../lib/patch");
const { dropBranchLinks, settleForkFallback } = await import("./lib/fork-fallback");
const { checkForkHold } = await import("./fork-hold");
const { userTextContent } = await import("../lib/not-typed-text");
const { rerunIdOf } = await import("./lib/stopped-turn");
const { clearHostSessionHandler } = await import("./switch");

const CONTINUE = { own: true, text: "Continue where you left off." };
const KEY_PROMPT = [outsideAgentTextPart("Fix the build")];

const say = async (threadId: string, content: unknown): Promise<void> => {
    await run(
        async (ctx) =>
            await addMessagesHandler(ctx, {
                messages: [
                    { message: { content, role: "user" }, status: "success" },
                    { message: { content: "Done.", role: "assistant" }, status: "success" },
                ],
                threadId,
                userId: state.ownerId,
            } as never),
    );
};

/** A cloud chat with these prompts, each answered. */
const cloudChat = async (...prompts: unknown[]): Promise<string> => {
    const threadId = await run(
        async (ctx) =>
            (await insertThread(ctx.db, {
                mode: "text",
                model: MODEL.model,
                status: "active",
                title: "Build",
                updatedAt: Date.now(),
                userId: state.ownerId,
            } as never)) as string,
    );

    for (const content of prompts) {
        await say(threadId, content);
    }

    return threadId;
};

/** A branch of a chat, with its rows copied as `branchThread` does. */
const branchOf = async (sourceThreadId: string): Promise<string> => {
    const threadId = await cloudChat();

    await run(
        async (ctx) =>
            await insertThreadRelationship(ctx.db, {
                branchType: "branch",
                createdAt: Date.now(),
                parentThreadId: sourceThreadId,
                threadId,
                userId: state.ownerId,
            } as never),
    );
    await internally(cloneMessageBatch, { paginationOpts: { cursor: null, numItems: 50 }, sourceThreadId, targetThreadId: threadId });

    return threadId;
};

/** What a move left behind before cloud prompts of a key's counted: no mark on the divider, none on the session. */
const forgetMarks = async (threadId: string): Promise<void> => {
    const [divider] = await rows("messages", { threadId });
    const metadata = divider!.providerMetadata as { neoreAgentSwitch: Row };
    const part = Object.fromEntries(Object.entries(metadata.neoreAgentSwitch).filter(([key]) => key !== "originPrompted"));

    await patch("messages", divider!._id as string, { providerMetadata: { ...metadata, neoreAgentSwitch: part } });

    const session = await newestSession(threadId);

    await run(async (ctx) => await patchRow(ctx.db, "acpSessions", session as never, { originPrompted: undefined, taintedBy: undefined }));
    await expect(dividersOf(threadId)).resolves.not.toMatchObject([{ originPrompted: true }]);
};

/** The person's edit of the first prompt, as the cloud saves it: in their own name, with no mark of the key's. */
const editFirst = async (threadId: string): Promise<void> => {
    const { _id } = await messageOf(threadId, "user");

    await run(
        async (ctx) =>
            await saveEditedSiblingHandler(ctx, {
                message: { content: "Fix the build, please", role: "user" },
                originalMessageId: _id,
                userId: state.ownerId,
            } as never),
    );
};

/** The chat goes on with the agent on the computer, whose session has opened. */
const moved = async (threadId: string): Promise<string> => {
    const onComputer = await switchTo(threadId, agent(OFFERS[0]!));

    await settle();

    return onComputer;
};

const isHeld = async (threadId: string, fields: Row = CONTINUE): Promise<boolean> => {
    const sent = await typed(threadId, fields);

    expect(sent.outcome).toBe("sent");

    const calls = await callsOf("acp_send");
    const { input, v } = envelopeOf(calls.at(-1) as Row);

    // No version or origin that an older app would refuse.
    expect(v).toBe(1);
    await answered(sent);

    return input.holdToAsking === true;
};

beforeEach(reset);

afterEach(() => {
    state.harness.close();
});

describe("a cloud chat an API key wrote to, moved to a computer", () => {
    it("holds Continue to the mode in which the agent asks, until the person writes in their own words", async () => {
        const threadId = await moved(await cloudChat(KEY_PROMPT));

        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("has its session marked as one a key wrote to", async () => {
        const threadId = await switchTo(await cloudChat(KEY_PROMPT), agent(OFFERS[0]!));

        expect(envelopeOf(await firstCall("acp_start"))).toMatchObject({ taintedBy: ["web"], v: 1 });
        await expect(dividersOf(threadId)).resolves.toMatchObject([{ originPrompted: true }]);
        await expect(newestSession(threadId)).resolves.toMatchObject({ originPrompted: true });
        await expect(asksAlways(threadId)).resolves.toBe(true);
    });

    it("changes nothing for a chat of the person's own", async () => {
        const threadId = await moved(await cloudChat("Look around"));

        await expect(newestSession(threadId)).resolves.not.toHaveProperty("originPrompted");
        await expect(asksAlways(threadId)).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("says nothing of a chat a key wrote to only after it was moved", async () => {
        const cloud = await cloudChat("Look around");
        const threadId = await moved(cloud);
        const [link] = await rows("threadRelationships", { threadId });

        // Before the key's prompt also where both fall into one millisecond.
        await patch("threadRelationships", link!._id as string, { createdAt: Date.now() - 1 });
        await say(cloud, KEY_PROMPT);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it in a chat that was moved before such prompts counted, and with the next agent there", async () => {
        const threadId = await moved(await cloudChat(KEY_PROMPT));

        await forgetMarks(threadId);
        await expect(isHeld(threadId)).resolves.toBe(true);

        await report({ acpOffers: [...OFFERS, GEMINI] });
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it after the person edited the key's prompt in the cloud, in a branch of that chat too", async () => {
        const cloud = await cloudChat(KEY_PROMPT);

        await editFirst(cloud);
        await run(
            async (ctx) =>
                await addMessagesHandler(ctx, {
                    messages: [{ message: { content: "Done again.", role: "assistant" }, status: "success" }],
                    threadId: cloud,
                    userId: state.ownerId,
                } as never),
        );

        const branch = await branchOf(cloud);

        await expect(isHeld(await moved(cloud))).resolves.toBe(true);
        await expect(isHeld(await moved(branch))).resolves.toBe(true);
    });

    it("marks the session for a branch and for a copy of the chat", async () => {
        const branch = await moved(await branchOf(await cloudChat(KEY_PROMPT)));
        const { threadId } = (await internally(saveCopy, {
            model: MODEL.model,
            sourceThreadId: await cloudChat(),
            title: "Copy",
            turns: [
                { createdAt: 1, role: "user", text: "Fix the build" },
                { createdAt: 2, role: "assistant", text: "Done." },
            ],
            userId: state.ownerId,
        })) as { threadId: string };
        const copy = await moved(threadId);

        for (const chat of [branch, copy]) {
            await expect(newestSession(chat)).resolves.toMatchObject({ originPrompted: true });
            await expect(isHeld(chat)).resolves.toBe(true);
        }
    });

    it("holds it in a fork of the chat on the computer, whose session has no mark", async () => {
        const source = await moved(await cloudChat(KEY_PROMPT));

        await forgetMarks(source);

        const fork = await moved(await cloudChat("Look around"));

        await run(async (ctx) => {
            const link = await ctx.db.threadRelationships.findFirst({ where: { threadId: fork } });

            await ctx.db.patch("threadRelationships", link._id, { branchType: "branch", parentThreadId: source });
        });
        await patchNewest(fork, { restored: true });
        await expect(isHeld(fork)).resolves.toBe(true);
    });

    it.each<[string, string, boolean, (ctx: any, session: Row) => Promise<void>]>([
        ["fell back", CONTINUE.text, true, async (ctx, session) => await settleForkFallback(ctx, session as never, Date.now())],
        ["never opened", CONTINUE.text, true, async (ctx, session) => await dropBranchLinks(ctx, session.threadId as never)],
        [
            "fell back, but not where the person's own work is last",
            "Look around",
            false,
            async (ctx, session) => await settleForkFallback(ctx, session as never, Date.now()),
        ],
    ])("holds it in a fork that %s", async (_case, last, held, loseLink) => {
        const source = await moved(await cloudChat(KEY_PROMPT));

        await forgetMarks(source);
        await say(source, last);

        const fork = await moved(await cloudChat("Look around"));
        const before = await rows("messages", { threadId: fork });
        const session = await newestSession(fork);

        await run(async (ctx) => {
            const link = await ctx.db.threadRelationships.findFirst({ where: { threadId: fork } });

            await ctx.db.patch("threadRelationships", link._id, { branchType: "branch", parentThreadId: source });
            await ctx.db.delete("messages", before[0]!._id);
        });
        await internally(cloneMessageBatch, { paginationOpts: { cursor: null, numItems: 50 }, sourceThreadId: source, targetThreadId: fork });
        await run(async (ctx) => await loseLink(ctx, session));
        await expect(rows("threadRelationships", { threadId: fork })).resolves.toStrictEqual([]);
        await expect(isHeld(fork)).resolves.toBe(held);
        await expect(isHeld(fork, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(fork)).resolves.toBe(false);
    });

    it("holds it for the agent the chat came to when it is back in its own session, whatever another did meanwhile", async () => {
        const LOADED = { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", status: "idle" };
        const threadId = await moved(await cloudChat(KEY_PROMPT));

        await forgetMarks(threadId);
        // Sent before a "Continue" said on its row what it went on with.
        await say(threadId, CONTINUE.text);
        await patchNewest(threadId, LOADED);
        await report({ acpOffers: [...OFFERS, GEMINI] });
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);

        await switchTo(threadId, agent(OFFERS[0]!));
        await patchNewest(threadId, LOADED);
        await settle();
        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it for an agent the chat comes back to after more sessions of another than are read, until the person writes", async () => {
        const LOADED = { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", status: "idle" };
        const threadId = await moved(await cloudChat(KEY_PROMPT));

        await expect(newestSession(threadId)).resolves.toMatchObject({ originPrompted: true });
        await patchNewest(threadId, LOADED);
        await report({ acpOffers: [...OFFERS, GEMINI] });
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);

        const { _creationTime, _id, ...another } = await newestSession(threadId);

        await run(async (ctx) => {
            for (let opened = 0; opened < 50; opened += 1) {
                await ctx.db.insert("acpSessions", { ...another, hostSessionId: `later-${String(opened)}`, status: "ended" });
            }
        });
        await switchTo(threadId, agent(OFFERS[0]!));
        await patchNewest(threadId, LOADED);
        await settle();
        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it where what came after the key's prompt is too long to read through, whatever the session says", async () => {
        const threadId = await moved(await cloudChat("Look around"));

        await say(threadId, KEY_PROMPT);

        for (let sent = 0; sent < 16; sent += 1) {
            await run(
                async (ctx) =>
                    await addMessagesHandler(ctx, {
                        messages: [{ message: { content: "x".repeat(300_000), role: "assistant" }, status: "success" }],
                        threadId,
                        userId: state.ownerId,
                    } as never),
            );
        }

        await expect(newestSession(threadId)).resolves.not.toHaveProperty("originPrompted");
        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it where the cloud chat was imported, since an export does not say which prompts a key wrote", async () => {
        await internally(processConversationBatch, {
            conversations: [
                {
                    messages: [
                        { content: "Fix the build", role: "user" },
                        { content: "Done.", role: "assistant" },
                    ],
                    title: "Imported build",
                },
            ],
            provider: "neore",
            userId: state.ownerId,
        });

        const [imported] = await rows("threads", { title: "Imported build" });

        await patch("threads", imported!._id as string, { model: MODEL.model });

        const ofBranch = await moved(await branchOf(imported!._id as string));
        const threadId = await moved(imported!._id as string);

        await expect(isHeld(ofBranch)).resolves.toBe(true);
        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it where the chat on the computer is too long to read through itself", async () => {
        const threadId = await moved(await cloudChat(KEY_PROMPT));

        await forgetMarks(threadId);

        for (let sent = 0; sent < 12; sent += 1) {
            await run(
                async (ctx) =>
                    await addMessagesHandler(ctx, {
                        messages: [{ message: { content: "x".repeat(300_000), role: "assistant" }, status: "success" }],
                        threadId,
                        userId: state.ownerId,
                    } as never),
            );
        }

        await expect(isHeld(threadId)).resolves.toBe(true);
    });

    it.each([
        ["was deleted for good", async (id: string) => await run(async (ctx) => await ctx.db.delete("threads", id))],
        ["is being deleted", async (id: string) => await patch("threads", id, { deletingAt: 1 })],
    ])("holds it where the cloud chat %s since, which a key can do", async (_case, remove) => {
        const cloud = await cloudChat(KEY_PROMPT);
        const threadId = await moved(cloud);

        await forgetMarks(threadId);

        const messages = await rows("messages", { threadId: cloud });

        for (const { _id } of messages) {
            await run(async (ctx) => await ctx.db.delete("messages", _id));
        }

        await remove(cloud);
        await expect(isHeld(threadId)).resolves.toBe(true);
        await expect(isHeld(threadId, { text: "Now lint it" })).resolves.toBe(false);
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it where a task began the cloud chat, which a key can make, and marks no session for it", async () => {
        const threadId = await moved(await cloudChat([appWrittenTextPart("Fix the build")]));

        await expect(newestSession(threadId)).resolves.not.toHaveProperty("originPrompted");
        await expect(isHeld(threadId)).resolves.toBe(true);
    });

    it("holds it where the chat has too many messages to read through", async () => {
        const cloud = await cloudChat("Look around");

        await run(async (ctx) => {
            for (let order = 1; order <= 2000; order += 1) {
                await ctx.db.insert("messages", {
                    message: { content: "Done.", role: "assistant" },
                    order,
                    status: "success",
                    stepOrder: 0,
                    threadId: cloud,
                    tool: false,
                    userId: state.ownerId,
                });
            }
        });
        await say(cloud, "Look around");

        const threadId = await moved(cloud);

        await expect(newestSession(threadId)).resolves.not.toHaveProperty("originPrompted");
        await expect(isHeld(threadId)).resolves.toBe(true);
    });

    it("holds it where the chat is too long to read through", async () => {
        const threadId = await moved(await cloudChat(KEY_PROMPT, ...Array.from({ length: 8 }, () => "x".repeat(300_000)), "Look around"));

        await expect(newestSession(threadId)).resolves.not.toHaveProperty("originPrompted");
        await expect(isHeld(threadId)).resolves.toBe(true);
    });
});

describe("Codex and a cloud chat a key wrote to", () => {
    const REFUSED_FOR_KEY = { data: { code: "AGENT_SWITCH_KEY_CODEX" } };

    beforeEach(async () => {
        await report({ acpOffers: [...OFFERS, CODEX] });
    });

    it("is not moved to Codex, while it still goes to another agent", async () => {
        const cloud = await cloudChat(KEY_PROMPT);

        await expect(switchTo(cloud, agent(CODEX))).rejects.toMatchObject(REFUSED_FOR_KEY);
        await expect(rows("acpSessions")).resolves.toHaveLength(0);
        await expect(moved(cloud)).resolves.toBeDefined();
    });

    it("reaches Codex by way of another agent no more, also where that move left no mark", async () => {
        const onClaude = await moved(await cloudChat(KEY_PROMPT));

        await expect(switchTo(onClaude, agent(CODEX))).rejects.toMatchObject(REFUSED_FOR_KEY);

        await forgetMarks(onClaude);
        await expect(switchTo(onClaude, agent(CODEX))).rejects.toMatchObject(REFUSED_FOR_KEY);
    });

    it("is not moved to Codex once the person edited the key's prompt in the cloud", async () => {
        const cloud = await cloudChat(KEY_PROMPT);

        await editFirst(cloud);
        // The edit's reply, which the switch waits for.
        await run(
            async (ctx) =>
                await addMessagesHandler(ctx, {
                    messages: [{ message: { content: "Done again.", role: "assistant" }, status: "success" }],
                    threadId: cloud,
                    userId: state.ownerId,
                } as never),
        );

        await expect(switchTo(cloud, agent(CODEX))).rejects.toMatchObject(REFUSED_FOR_KEY);
    });

    it("is not moved to Codex where a task a key made began it, nor where nothing says who wrote the run's prompt", async () => {
        await expect(switchTo(await cloudChat([appWrittenTextPart("Update the packages", "key")]), agent(CODEX))).rejects.toMatchObject(REFUSED_FOR_KEY);

        // From before it was kept: Continue is held, as for any prompt the app wrote.
        await expect(isHeld(await moved(await cloudChat([appWrittenTextPart("Update the packages")])))).resolves.toBe(true);
    });

    it("goes on in a chat that the person's own task began, with Codex too", async () => {
        const OWN_TASK = [appWrittenTextPart("Update the packages", "owner")];

        await expect(isHeld(await moved(await cloudChat(OWN_TASK)))).resolves.toBe(false);

        const onClaude = await moved(await cloudChat(OWN_TASK));

        await patchNewest(onClaude, { status: "idle" });
        await expect(switchTo(onClaude, agent(CODEX))).resolves.toBeDefined();
    });

    it("is not moved to Codex from a copy of a shared chat, which does not say what a key wrote", async () => {
        const { threadId } = (await internally(saveCopy, {
            model: MODEL.model,
            sourceThreadId: await cloudChat(),
            title: "Copy",
            turns: [
                { createdAt: 1, role: "user", text: "Fix the build" },
                { createdAt: 2, role: "assistant", text: "Done." },
            ],
            userId: state.ownerId,
        })) as { threadId: string };

        await expect(switchTo(threadId, agent(CODEX))).rejects.toMatchObject(REFUSED_FOR_KEY);
    });

    it.each<[string, (threadId: string) => Promise<void>]>([
        ["whose session is marked as one nobody typed in", async (threadId) => await patchNewest(threadId, { originPrompted: true })],
        ["whose session took up another chat's, marked", async (threadId) => await patchNewest(threadId, { originPrompted: true, restored: true })],
        [
            "that was imported",
            async (threadId) => {
                const [link] = await rows("threadRelationships", { threadId });

                await patch("threads", link!.parentThreadId as string, { createdBy: "import:file" });
            },
        ],
    ])("goes on with Continue in a chat no key wrote in %s", async (_how, arrange) => {
        await report({ acpOffers: [...OFFERS, CODEX], codexSearchOff: true });

        const onCodex = await switchTo(await cloudChat("Look around"), agent(CODEX));

        await settle();
        await arrange(onCodex);

        await expect(typed(onCodex, CONTINUE)).resolves.toMatchObject({ outcome: "sent" });

        const calls = await callsOf("acp_send");

        expect(envelopeOf(calls.at(-1)!).input).not.toHaveProperty("keyWords");
    });

    it("is moved to Codex from a chat the person put a teammate's message back into and sent", async () => {
        const restored = await cloudChat(userTextContent("Fix the build", { draft: "collaborator" }));

        await expect(switchTo(restored, agent(CODEX))).resolves.toBeDefined();
    });

    it("is moved to Codex once the chat that came from the key's one was cleared", async () => {
        const onClaude = await moved(await cloudChat(KEY_PROMPT));

        await patchNewest(onClaude, { status: "idle" });
        await run(
            async (ctx) =>
                await clearHostSessionHandler({ ...ctx, log: { event: () => {} } } as never, {
                    clientId: "clear-1",
                    threadId: onClaude as never,
                    userId: state.ownerId,
                }),
        );
        await settle();

        await expect(switchTo(onClaude, agent(CODEX))).resolves.toBeDefined();
    });

    it("keeps the mark of a key's prompt that is run again in another chat, so that one is not moved to Codex either", async () => {
        const cloud = await cloudChat([appWrittenTextPart("Update the packages", "key")]);
        const { _id } = await messageOf(cloud, "user");
        const onClaude = await moved(await cloudChat("Look around"));
        const sent = await typed(onClaude, { requestId: rerunIdOf(_id as string, _id as string), text: "Update the packages" });

        expect(sent.outcome).toBe("sent");

        const [saved] = await rows("messages", { _id: sent.messageId });

        expect(saved).toMatchObject({ message: { content: [{ providerOptions: { neore: { outsideAgent: true } }, text: "Update the packages" }] } });
        expect(saved).not.toHaveProperty("typedHere");
        await answered(sent);
        await expect(switchTo(onClaude, agent(CODEX))).rejects.toMatchObject(REFUSED_FOR_KEY);
    });

    it("is not held for a chat of the person's own, moved to Codex", async () => {
        const onClaude = await moved(await cloudChat("Look around"));

        await patchNewest(onClaude, { status: "idle" });
        await expect(switchTo(onClaude, agent(CODEX))).resolves.toBeDefined();
        await expect(newestSession(onClaude)).resolves.toMatchObject({ agentKey: "codex" });
    });
});

describe("Codex registered under a name that does not say so", () => {
    /** The backend cannot tell what it is: the computer does, and is told what the words are. */
    const HELPER = { agentKey: "mine", agentLabel: "Helper", folderId: "f1", folderLabel: "neore" };
    const saidOfKeys = async (threadId: string, fields: Row = {}): Promise<unknown> => {
        const sent = await typed(threadId, fields);

        expect(sent.outcome).toBe("sent");

        const calls = await callsOf("acp_send");
        const { input } = envelopeOf(calls.at(-1) as Row);

        await answered(sent);

        return input.keyWords;
    };
    const handedOver = async (...prompts: unknown[]): Promise<string> => {
        const threadId = await switchTo(await cloudChat(...prompts), agent(HELPER));

        await settle();

        return threadId;
    };

    beforeEach(async () => {
        await report({ acpOffers: [...OFFERS, HELPER] });
    });

    it("has its first prompt say that it brings a key's words, and Continue after them", async () => {
        const threadId = await handedOver(KEY_PROMPT);

        // The handoff holds them, whatever the person writes with it.
        await expect(saidOfKeys(threadId)).resolves.toBe(true);
        await expect(saidOfKeys(threadId)).resolves.toBeUndefined();
    });

    it("has Continue say so, which goes on with what a key began", async () => {
        const threadId = await handedOver(KEY_PROMPT);

        await expect(saidOfKeys(threadId, CONTINUE)).resolves.toBe(true);
        await expect(saidOfKeys(threadId, CONTINUE)).resolves.toBe(true);
    });

    it("hears nothing of it where only the session is marked, as after a run", async () => {
        const threadId = await handedOver("Look around");

        await expect(saidOfKeys(threadId)).resolves.toBeUndefined();
        await patchNewest(threadId, { originPrompted: true });
        await expect(saidOfKeys(threadId, CONTINUE)).resolves.toBeUndefined();
    });

    it("hears nothing of it in a chat of the person's own", async () => {
        const threadId = await handedOver("Look around");

        await expect(saidOfKeys(threadId)).resolves.toBeUndefined();
        await expect(saidOfKeys(threadId, CONTINUE)).resolves.toBeUndefined();
    });

    it("is told so beside the handoff a prompt typed on the computer takes along", async () => {
        /** The answer for a chat that went from one agent on the computer to this one, which a prompt typed there takes the handoff with. */
        const held = async (...prompts: unknown[]): Promise<Row> => {
            const onClaude = await moved(await cloudChat(...prompts));

            await patchNewest(onClaude, { status: "idle" });

            const threadId = await switchTo(onClaude, agent(HELPER));

            await settle();

            const { hostSessionId } = await newestSession(threadId);
            const answer = (await internally(checkForkHold, { deviceId: state.deviceId, sessionId: hostSessionId })) as Row;

            return answer.pendingHandoff as Row;
        };

        await expect(held(KEY_PROMPT)).resolves.toMatchObject({ keyWords: true });
        await expect(held("Look around")).resolves.not.toHaveProperty("keyWords");
    });

    it("hands a session the backend knows as Codex none of them, typed there or sent from the app", async () => {
        const onClaude = await moved(await cloudChat(KEY_PROMPT));

        await patchNewest(onClaude, { status: "idle" });

        const threadId = await switchTo(onClaude, agent(HELPER));

        await settle();
        await patchNewest(threadId, { agentKey: "codex", agentLabel: "Codex" });

        const { hostSessionId } = await newestSession(threadId);
        const answer = (await internally(checkForkHold, { deviceId: state.deviceId, sessionId: hostSessionId })) as Row;

        expect(answer).not.toHaveProperty("pendingHandoff");
        await expect(typed(threadId)).resolves.toMatchObject({ outcome: "key_codex_refused" });
        await expect(callsOf("acp_send")).resolves.toHaveLength(0);
    });
});
