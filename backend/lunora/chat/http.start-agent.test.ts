/**
 * `/chat/start` on a thread whose agent was switched (harness-switch.md, S1): the model the stream is
 * configured with comes from the thread's path, not from the composer, and only for a model the registry knows.
 * The thread, its rows and the lookups behind the gate are real; the runtime around the handler is faked.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runAgentModelOf } from "../agent/agent-switch";
import { enqueueJob } from "../lib/job-queue";
import { chatLogger } from "../lib/logger";
import schema from "../schema";
import { gateThreadActionHandler, ownerRequestOpenFor } from "./functions";
import { documentBudgetBytes } from "./lib/document-budget";
import { switchThreadAgentHandler } from "./agent-switch";
import { runChatStart } from "./http";

const savedPrompts: unknown[] = [];
const createdThreads: { language?: string; organizationId?: string }[] = [];

/** Whether the signed-in caller is a guest. */
const caller = vi.hoisted(() => {
    return { isAnonymous: false };
});

vi.mock("../auth/lib/helper", () => {
    return {
        getCurrentUserInternal: async () => {
            return { _id: "owner-user", isAnonymous: caller.isAnonymous };
        },
    };
});
vi.mock("../lib/thread-shard", () => {
    return { threadShardFor: async () => "shard" };
});
vi.mock("../lib/http-shard", () => {
    return { inShard: async (ctx: unknown, _shardKey: string, handler: (ctx: unknown) => Promise<unknown>) => await handler(ctx) };
});
vi.mock("../lib/job-queue", () => {
    return { enqueueJob: vi.fn(async () => {}) };
});
vi.mock("./lib/daily-limit", () => {
    return {
        chargeDailyLimit: async () => {
            return { ok: true };
        },
    };
});
vi.mock("./lib/get-agent", () => {
    return {
        default: async () => {
            return {
                saveMessage: async (_ctx: unknown, args: unknown) => {
                    savedPrompts.push(args);

                    return { messageId: "saved-prompt" };
                },
            };
        },
    };
});
/** What the send scheduled through `httpScheduler`: the title jobs, and a retry of a failed `afterOwnerMessage`. */
const scheduled = vi.hoisted(() => [] as { args: unknown; delayMs: number }[]);

vi.mock("../lib/http-scheduler", () => {
    return {
        httpScheduler: () => {
            return {
                runAfter: async (delayMs: number, _reference: unknown, args: unknown) => {
                    scheduled.push({ args, delayMs });
                },
            };
        },
    };
});

const OWNER = "owner-user";
const A = "openai/gpt-4.1-mini";
const B = "google/gemini-2.5-flash-lite";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
const ids: Record<string, string> = {};
let streamingConfigs: { model: string }[] = [];
let agentModelQueries = 0;
let activeLeafCalls: { runModel?: string }[] = [];
/** Every mutation a send made, by reference, and whether the sub-agent side's call after the save fails. */
let mutationCalls: { args: unknown; ref: string }[] = [];
let failAfterMessage = false;
/** What the send's claim answers (`claimChatStart`), for a send with a `clientMessageId`. */
let claimOutcome: unknown = null;
let failStream = false;
let attachedMediaType = "audio/wav";
/** The rows `getFileForUser` answers for a file id, over the voice note it answers for any other. */
let fileRows: Record<string, unknown> = {};
/** The arguments of every `getUserPreferencesQuery` a send made, and what it answers (an error is thrown). */
let preferenceQueries: unknown[] = [];
let preferencesAnswer: unknown = null;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body);

const insertRow = async (name: string, order: number, stepOrder: number, role: "assistant" | "user", value: string) => {
    ids[name] = await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: role === "user" ? { content: value, role } : { content: [{ text: value, type: "text" }], role },
                order,
                status: "success",
                stepOrder,
                text: value,
                threadId,
                tool: false,
                userId: OWNER,
            }),
    );
};

/** A runtime ctx whose lookups read the harness's rows. */
const fakeContext = (): any => {
    const context = {
        auth: {
            getIdentity: async () => {
                return { sessionId: "session-1" };
            },
        },
        // The prompt check of a media send (`lib/media-prompt-safety.ts`): clean here.
        runAction: async () => {
            return { verdict: "clean" };
        },
        runMutation: async (reference: { __lunoraRef: string }, args: any) => {
            mutationCalls.push({ args, ref: reference.__lunoraRef });

            if (reference.__lunoraRef.endsWith("FileAttach") || reference.__lunoraRef.endsWith("ThreadAttach")) {
                return { claimedAt: Date.now(), gated: [] };
            }

            if (reference.__lunoraRef === "sub_agents_functions:afterOwnerMessage" && failAfterMessage) {
                throw new Error("afterOwnerMessage failed");
            }

            if (reference.__lunoraRef === "chat_start_claim:claimChatStart") {
                return claimOutcome;
            }

            if (reference.__lunoraRef === "chat_goals_internal:startGoal") {
                return { error: "A goal is already running here.", ok: false };
            }

            if (reference.__lunoraRef === "chat_streaming:createStreamWithMessage" && failStream) {
                throw new Error("stream write failed");
            }

            if (reference.__lunoraRef === "chat_streaming:createStreamWithMessage") {
                streamingConfigs.push(args.streamingConfig);

                return "stream-1";
            }

            if (reference.__lunoraRef === "chat_functions:createThreadWithInitialMessage") {
                createdThreads.push(args);

                return { messageId: "m-new", threadId: "t-new" };
            }

            if (reference.__lunoraRef === "agent_branches:setActiveLeaf") {
                activeLeafCalls.push(args);
            }

            return null;
        },
        runQuery: async (reference: { __lunoraRef: string }, args: any) => {
            switch (reference.__lunoraRef) {
                case "agent_agent_switch:getRunAgentModel": {
                    agentModelQueries += 1;

                    return await run(async (ctx) => await runAgentModelOf(ctx, args));
                }
                // A voice note the caller uploaded.
                case "agent_files:getFileForUser": {
                    return fileRows[args.fileId] ?? { filename: "note.wav", hash: "h", mediaType: attachedMediaType, storageId: "agent-files/note" };
                }
                case "agent_messages:getMessagesByIds": {
                    return await run(async (ctx) => await Promise.all(args.messageIds.map(async (id: string) => await ctx.db.get("messages", id))));
                }
                case "agent_threads:getThreadInternal": {
                    return await run(async (ctx) => await ctx.db.get("threads", args.threadId));
                }
                case "auth_functions:getUserPreferencesQuery": {
                    preferenceQueries.push(args);

                    if (preferencesAnswer instanceof Error) {
                        throw preferencesAnswer;
                    }

                    return preferencesAnswer;
                }
                // The caller's sign-in is a valid session in the personal space.
                case "auth_session_organization:getSessionOrganizationForCap": {
                    return { organizationId: null };
                }
                case "chat_functions:gateThreadAction": {
                    return await run(async (ctx) => await gateThreadActionHandler(ctx, args));
                }
                case "chat_functions:ownerRequestOpenFor": {
                    return await run(async (ctx) => await ctx.runQuery(ownerRequestOpenFor, args));
                }
                case "source_control_pr_watch_wake_lease:wakeLeaseHeldFor": {
                    const { wakeLeaseHeld } = await import("../source-control/pr-watch-wake-lease");

                    // As the query does: keyed on the thread, under the thread's owner.
                    return await run(async (ctx) => {
                        const thread = await ctx.db.get("threads", args.threadId);

                        return await wakeLeaseHeld(ctx, thread.userId, args.threadId, Date.now());
                    });
                }
                default: {
                    return null;
                }
            }
        },
        storage: { getSignedUrl: async () => "https://files.test/note" },
    };

    return { ...context, forShard: () => context };
};

const start = async (body: Record<string, unknown>): Promise<Response> =>
    await runChatStart(fakeContext(), { model: A, prompt: "next", threadId, ...body } as never, "secret");

const switchTo = async (model: string) =>
    await run(
        async (ctx) =>
            await switchThreadAgentHandler(ctx, { clientId: `c-${model}`, target: { kind: "model", model }, threadId: threadId as never, userId: OWNER }),
    );

beforeEach(async () => {
    savedPrompts.length = 0;
    streamingConfigs = [];
    agentModelQueries = 0;
    activeLeafCalls = [];
    mutationCalls = [];
    failAfterMessage = false;
    claimOutcome = null;
    failStream = false;
    fileRows = {};
    preferenceQueries = [];
    preferencesAnswer = null;
    caller.isAnonymous = false;
    scheduled.length = 0;
    harness = lunoraTest(schema as never);
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { model: A, status: "active", title: "T", userId: OWNER }));
    await insertRow("u1", 0, 0, "user", "hello");
    await insertRow("a1", 0, 1, "assistant", "hi");
});

afterEach(() => {
    harness.close();
});

describe("/chat/start while a pull request watch is waking the chat", () => {
    const linkWithLease = async (lease: number) =>
        await run(
            async (ctx) =>
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 0,
                    kind: "linked",
                    number: 7,
                    repository: "octo/hello",
                    threadId,
                    title: "pull",
                    url: "https://github.com/octo/hello/pull/7",
                    userId: OWNER,
                    watchWakeLeaseUntil: lease,
                }),
        );

    const shareChat = async (permission: "read" | "write") => {
        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { userId: "chat-owner" });
            await ctx.db.insert("threadAccess", {
                grantedAt: 0,
                grantedBy: "chat-owner",
                ownerId: "chat-owner",
                permission,
                revision: 1,
                threadId,
                userId: OWNER,
            });
        });
    };

    it("refuses a collaborator's reply too: the lease sits on the thread owner's link, not the replier's", async () => {
        // The chat belongs to someone else; the signed-in replier is a collaborator with write access, and no link of their own.
        await shareChat("write");
        await run(async (ctx) => {
            await ctx.db.insert("pullRequestThreads", {
                createdAt: 0,
                kind: "linked",
                number: 7,
                repository: "octo/hello",
                threadId,
                title: "pull",
                url: "https://github.com/octo/hello/pull/7",
                userId: "chat-owner",
                watchWakeLeaseUntil: Date.now() + 60_000,
            });
        });

        const response = await start({});

        expect([response.status, savedPrompts.length, mutationCalls.length]).toEqual([409, 0, 0]);
    });

    it("answers a caller without write access as for any other chat, and tells it nothing of the wake", async () => {
        // Another user's chat, shared with the caller for reading only: the access refusal comes first, so a wake cannot be probed.
        await shareChat("read");
        await run(async (ctx) => {
            await ctx.db.insert("pullRequestThreads", {
                createdAt: 0,
                kind: "linked",
                number: 7,
                repository: "octo/hello",
                threadId,
                title: "pull",
                url: "https://github.com/octo/hello/pull/7",
                userId: "chat-owner",
                watchWakeLeaseUntil: Date.now() + 60_000,
            });
        });

        const response = await start({});

        expect(response.status).toBe(404);
        expect([savedPrompts.length, mutationCalls.length]).toEqual([0, 0]);
    });

    it("refuses the reply with a conflict before anything is written, and lets it through once the lease is released", async () => {
        const linkId = await linkWithLease(Date.now() + 60_000);
        const refused = await start({});

        expect(refused.status).toBe(409);
        await expect(refused.json()).resolves.toMatchObject({ error: "A pull request watch is replying to this chat. Try again in a moment." });
        expect(savedPrompts).toStrictEqual([]);
        expect(mutationCalls).toStrictEqual([]);
        expect(streamingConfigs).toStrictEqual([]);

        await run(async (ctx) => {
            await ctx.db.patch("pullRequestThreads", linkId, { watchWakeLeaseUntil: 0 });
        });

        const allowed = await start({});

        expect(allowed.status).toBe(200);
        expect(streamingConfigs).toHaveLength(1);
    });
});

describe("/chat/start while the owner has a request open", () => {
    /** The chat is the owner's, shared with the signed-in caller for writing; the owner's tool approval waits on the latest turn. */
    const openOwnersRequest = async (callerIsOwner: boolean) => {
        await run(async (ctx) => {
            if (!callerIsOwner) {
                await ctx.db.patch("threads", threadId, { userId: "chat-owner" });
                await ctx.db.insert("threadAccess", {
                    grantedAt: 0,
                    grantedBy: "chat-owner",
                    ownerId: "chat-owner",
                    permission: "write",
                    revision: 1,
                    threadId,
                    userId: OWNER,
                });
            }

            const asker = callerIsOwner ? OWNER : "chat-owner";

            await ctx.db.insert("messages", {
                message: {
                    content: [
                        { input: {}, toolCallId: "call-1", toolName: "someTool", type: "tool-call" },
                        { approvalId: "appr-1", toolCallId: "call-1", type: "tool-approval-request" },
                    ],
                    role: "assistant",
                },
                order: 1,
                status: "success",
                stepOrder: 0,
                text: "",
                threadId,
                tool: false,
                userId: asker,
            });
            await ctx.db.insert("toolApprovalRuns", {
                approvalId: "appr-1",
                config: {
                    autoMediaEnrichment: false,
                    instructions: "system prompt",
                    mcpServerNames: [],
                    model: A,
                    replyKey: "reply-A",
                    researchDepth: "balanced",
                    searchMode: "chat",
                    shouldAutoContinue: true,
                    startedBy: asker,
                    toolNames: ["someTool"],
                },
                createdAt: Date.now(),
                status: "pending",
                threadId,
                userId: asker,
            });
        });
    };

    it("refuses a collaborator's message with a conflict before anything is saved, and the owner's request stays pending", async () => {
        await openOwnersRequest(false);

        const response = await start({});

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({ code: "OWNER_REQUEST_OPEN", error: "OWNER_REQUEST_OPEN" });
        expect([savedPrompts.length, mutationCalls.length, streamingConfigs.length]).toEqual([0, 0, 0]);

        const rows = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(rows.map((row: { status: string }) => row.status)).toStrictEqual(["pending"]);
    });

    it("gives back the claim of a refused send that has a client id, saving nothing", async () => {
        await openOwnersRequest(false);
        claimOutcome = { claim: "claim-1", outcome: "claimed" };

        const response = await start({ clientMessageId: "client-1" });

        expect(response.status).toBe(409);
        expect(savedPrompts).toHaveLength(0);
        expect(streamingConfigs).toHaveLength(0);
        expect(mutationCalls.map((call) => call.ref)).toStrictEqual(["chat_start_claim:claimChatStart", "chat_start_claim:releaseChatStart"]);
        expect(mutationCalls[1]?.args).toStrictEqual({ claim: "claim-1" });
    });

    it("answers a plain-text resend of a send already saved as a duplicate, not as a refusal", async () => {
        await openOwnersRequest(false);
        claimOutcome = { messageId: "m-first", outcome: "duplicate", streamId: "stream-first", streamUnclaimed: true, threadId };

        const response = await start({ clientMessageId: "client-1" });

        expect(response.status).toBe(200);
    });

    it("lets the owner's own message through: it moves the conversation past its own request", async () => {
        await openOwnersRequest(true);

        const response = await start({});

        expect(response.status).toBe(200);
        expect(streamingConfigs).toHaveLength(1);
    });

    it("lets a collaborator's message through when the owner has nothing open", async () => {
        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { userId: "chat-owner" });
            await ctx.db.insert("threadAccess", {
                grantedAt: 0,
                grantedBy: "chat-owner",
                ownerId: "chat-owner",
                permission: "write",
                revision: 1,
                threadId,
                userId: OWNER,
            });
        });

        const response = await start({});

        expect(response.status).toBe(200);
        expect(streamingConfigs).toHaveLength(1);
    });
});

describe("/chat/start after a switch", () => {
    it("runs a send on the thread's agent, not the composer's model", async () => {
        await switchTo(B);

        const response = await start({ model: A });

        expect(response.status).toBe(200);
        expect(streamingConfigs.at(-1)?.model).toBe(B);
    });

    it("keeps the composer's model for a thread that was never switched, without asking for an agent", async () => {
        const response = await start({ model: B });

        expect(response.status).toBe(200);
        expect(streamingConfigs.at(-1)?.model).toBe(B);
        expect(agentModelQueries).toBe(0);
    });

    it("runs a regenerate of an earlier turn on the model recorded on its path", async () => {
        await insertRow("u2", 1, 0, "user", "more");
        await insertRow("a2", 1, 1, "assistant", "sure");
        await switchTo(B);

        const response = await start({ model: B, parentId: ids.u1, regenerate: true });

        expect(response.status).toBe(200);
        expect(streamingConfigs.at(-1)?.model).toBe(A);
    });

    it("runs a regenerate of the latest turn on the model picked after its reply", async () => {
        // The divider hangs under the reply being redone, off the path through its prompt.
        await switchTo(B);

        const response = await start({ model: A, parentId: ids.u1, regenerate: true });

        expect(response.status).toBe(200);
        expect(streamingConfigs.at(-1)?.model).toBe(B);
        // The run's model reaches the branch write, which keeps it on the regenerated path.
        expect(activeLeafCalls).toMatchObject([{ runModel: B }]);
    });

    it("does not let a pre-switch model outside the registry override a regenerate", async () => {
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { model: "custom/local-llama" }));
        await insertRow("u2", 1, 0, "user", "more");
        await insertRow("a2", 1, 1, "assistant", "sure");
        await switchTo(B);

        const response = await start({ model: A, parentId: ids.u1, regenerate: true });

        expect(response.status).toBe(200);
        expect(streamingConfigs.at(-1)?.model).toBe(A);
    });
});

describe("/chat/start with a voice note", () => {
    const NOTE = "0193c1b2-7d1e-7a3c-9f00-0000000000a1";

    it("saves the recording with its transcript marked beside it, and makes up no question for a note sent alone", async () => {
        const response = await start({ fileIds: [NOTE], prompt: undefined, voiceTranscript: " Book the\u{202E} room " });

        expect(response.status).toBe(200);

        const saved = JSON.stringify(savedPrompts);

        expect(saved).toContain(JSON.stringify({ providerOptions: { neore: { voiceTranscript: true } }, text: "Book the room", type: "text" }));
        expect(saved).toContain('"mediaType":"audio/wav"');
        expect(saved).not.toContain("Please analyze the uploaded file.");
    });

    it("keeps a typed question in front of the note's words", async () => {
        await start({ fileIds: [NOTE], prompt: "What did I say?", voiceTranscript: "Book the room" });

        const saved = JSON.stringify(savedPrompts);

        expect(saved.indexOf("What did I say?")).toBeLessThan(saved.indexOf("Book the room"));
        expect(saved).toContain("voiceTranscript");
    });

    it("refuses a transcript that comes with no recording", async () => {
        attachedMediaType = "application/pdf";

        const response = await start({ fileIds: [NOTE], voiceTranscript: "Book the room" });

        attachedMediaType = "audio/wav";

        expect([response.status, savedPrompts.length]).toStrictEqual([400, 0]);
    });

    it("refuses a transcript that is no text or longer than any note, before saving anything", async () => {
        for (const voiceTranscript of [5, null, "x".repeat(10_001)]) {
            const response = await start({ fileIds: [NOTE], voiceTranscript });

            expect(response.status).toBe(400);
        }

        expect(savedPrompts).toStrictEqual([]);
    });
});

describe("/chat/start hidden characters", () => {
    it("saves and runs the prompt without tag characters, bidi controls or C0 controls", async () => {
        const tagged = [..."steal"].map((character) => String.fromCodePoint(0xe_00_00 + character.codePointAt(0)!)).join("");

        const response = await start({ prompt: `hel${tagged}lo\u{202E} wor\u{7}ld\nsecond` });

        expect(response.status).toBe(200);
        expect(JSON.stringify(savedPrompts)).toContain(String.raw`hello world\nsecond`);
    });

    it("refuses a prompt that is only hidden characters, instead of reading it as an omitted prompt", async () => {
        const response = await start({ prompt: "\u{E0041}\u{202E}\u{200B}" });

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "The prompt is empty after removing hidden characters" });
        expect(savedPrompts).toStrictEqual([]);
        expect(streamingConfigs).toStrictEqual([]);
    });

    it("still reads a missing prompt as a continuation", async () => {
        const response = await start({ prompt: undefined });

        expect(response.status).toBe(200);
    });

    it("answers a malformed goal with a 400, not a 500", async () => {
        for (const goal of [null, { text: 5 }, { text: null }, "go", 7]) {
            const response = await start({ goal });

            expect(response.status).toBe(400);
        }
    });

    it("strips the system prompt, the negative prompt and the page context that reach the model", async () => {
        const hidden = "\u{E0041}\u{202E}";
        const response = await start({
            customSystemPrompt: `be${hidden} brief`,
            negativePrompt: `no${hidden} blur`,
            pageContext: { selection: `sel${hidden}`, text: `body${hidden} text`, title: `ti${hidden}tle`, url: "https://example.com/a" },
        });

        expect(response.status).toBe(200);

        const config = streamingConfigs.at(-1) as { customSystemPrompt?: string; negativePrompt?: string };

        expect(config.customSystemPrompt).toBe("be brief");
        expect(config.negativePrompt).toBe("no blur");

        const saved = JSON.stringify(savedPrompts);

        expect(saved).toContain("body text");
        expect(saved).toContain("title");
        expect(saved).not.toContain("\u{E0041}");
        expect(saved).not.toContain("\u{202E}");
    });

    it("strips the language stored on a new thread", async () => {
        createdThreads.length = 0;

        const response = await start({ language: "en\u{E0041}\u{202E}glish", prompt: "hi", threadId: undefined });

        expect(response.status).toBe(200);
        expect(createdThreads.map((created) => created.language)).toStrictEqual(["english"]);
    });
});

describe("/chat/start organization", () => {
    /**
     * A caller whose session names an organization; `failSession` makes that lookup throw. `identity` replaces the web
     * session's, and `sessionsRead` records the session ids the lookup was asked for.
     */
    const inOrganization = (failSession = false, identity?: Record<string, unknown>, unconfirmed = false): any => {
        const base = fakeContext();
        const mutations: string[] = [];
        const sessionsRead: string[] = [];

        return {
            ...base,
            auth: {
                getIdentity: async () => identity ?? { sessionId: "session-1", userId: OWNER },
            },
            mutations,
            runMutation: async (reference: { __lunoraRef: string }, args: any) => {
                mutations.push(reference.__lunoraRef);

                return await base.runMutation(reference, args);
            },
            runQuery: async (reference: { __lunoraRef: string }, args: any) => {
                if (reference.__lunoraRef === "auth_session_organization:getSessionOrganizationForCap") {
                    sessionsRead.push(args.viaGrant === true ? `grant:${args.sessionId}` : args.sessionId);

                    if (failSession) {
                        throw new Error("session read failed");
                    }

                    // A session that is gone, expired, another user's or in an organization its user left.
                    return unconfirmed ? null : { organizationId: "org-1" };
                }

                return await base.runQuery(reference, args);
            },
            sessionsRead,
        };
    };

    it("creates a new chat with the caller's organization in the insert, with no later stamp", async () => {
        createdThreads.length = 0;

        const context = inOrganization();
        const response = await runChatStart(context, { model: A, prompt: "hi" } as never, "secret");

        expect(response.status).toBe(200);
        expect(createdThreads).toMatchObject([{ organizationId: "org-1" }]);
        expect(context.mutations).not.toContain("agent_threads:updateThread");
    });

    it("places an app's chat in the organization its grant's sign-in names", async () => {
        createdThreads.length = 0;

        // The extension, desktop and phone carry their sign-in as `gsid`, which reaches here as `grantSessionId`.
        const context = inOrganization(false, { grantSessionId: "grant-session-1", userId: OWNER });
        const response = await runChatStart(context, { model: A, prompt: "hi" } as never, "secret");

        expect(response.status).toBe(200);
        // Read as a grant: its session row must name one of the owner's own apps (`auth/lib/sign-in-standing.ts`).
        expect(context.sessionsRead).toStrictEqual(["grant:grant-session-1"]);
        expect(createdThreads).toMatchObject([{ organizationId: "org-1" }]);
    });

    it("refuses a signed-in caller whose identity names no sign-in, before saving anything, instead of using the personal space", async () => {
        createdThreads.length = 0;

        const context = inOrganization(false, { userId: OWNER });
        const response = await runChatStart(context, { model: A, prompt: "hi" } as never, "secret");

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("Sign in again") });
        expect(createdThreads).toStrictEqual([]);
        expect(context.mutations).toStrictEqual([]);
    });

    it("still starts a public API key caller's chat, whose run is held at ask by its origin", async () => {
        createdThreads.length = 0;

        const context = inOrganization(false, { userId: OWNER });
        const response = await runChatStart(context, { model: A, prompt: "hi" } as never, "secret", { origin: "outside_agent" });

        expect(response.status).toBe(200);
        expect(context.sessionsRead).toStrictEqual([]);
        expect(createdThreads).toHaveLength(1);
    });

    it("refuses a sign-in whose session cannot be confirmed, before saving anything, instead of using the personal space", async () => {
        createdThreads.length = 0;

        const context = inOrganization(false, undefined, true);
        const response = await runChatStart(context, { model: A, prompt: "hi" } as never, "secret");

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("Sign in again") });
        expect(createdThreads).toStrictEqual([]);
        expect(context.mutations).toStrictEqual([]);
    });

    it("saves nothing when the organization cannot be read", async () => {
        createdThreads.length = 0;

        await expect(runChatStart(inOrganization(true), { model: A, prompt: "hi" } as never, "secret")).rejects.toThrow("session read failed");
        expect(createdThreads).toStrictEqual([]);
    });
});

describe("/chat/start and a sub-agent's wait", () => {
    const afterMessageCalls = () => mutationCalls.filter((call) => call.ref === "sub_agents_functions:afterOwnerMessage").map((call) => call.args);

    it("tells the sub-agent side about the saved message, for a text send and an image send alike", async () => {
        const text = await start({ model: A });
        const image = await start({ model: "google/gemini-2.5-flash-image" });

        expect([text.status, image.status]).toStrictEqual([200, 200]);
        expect(afterMessageCalls()).toStrictEqual([{ threadId }, { threadId }]);
    });

    it("tells it again on a resend of a send whose stream never ran, which may have died before its own call", async () => {
        claimOutcome = { messageId: "m-first", outcome: "duplicate", streamId: "stream-first", streamUnclaimed: true, threadId };

        const response = await start({ clientMessageId: "client-1", model: A });

        expect(response.status).toBe(200);
        expect(afterMessageCalls()).toStrictEqual([{ threadId }]);
    });

    it("tells it on a resend whose run's submission fails again", async () => {
        claimOutcome = { messageId: "m-first", outcome: "duplicate", streamId: "stream-first", streamUnclaimed: true, threadId };
        vi.mocked(enqueueJob).mockRejectedValueOnce(new Error("queue down"));

        await expect(start({ clientMessageId: "client-3", model: A })).rejects.toThrow("queue down");
        expect(afterMessageCalls()).toStrictEqual([{ threadId }]);
    });

    it("tells it nothing for a send the claim refuses, which saved nothing, nor for a send that starts a thread", async () => {
        claimOutcome = { outcome: "in_progress" };

        const refused = await start({ clientMessageId: "client-2", model: A });

        claimOutcome = null;

        const fresh = await start({ model: A, threadId: undefined });

        expect([refused.status, fresh.status]).toStrictEqual([409, 200]);
        expect(afterMessageCalls()).toStrictEqual([]);
    });

    it("tells it about a prompt saved though its goal is refused", async () => {
        const response = await start({ goal: { text: "Ship the release" }, model: A });

        expect(response.status).toBe(400);
        expect(afterMessageCalls()).toStrictEqual([{ threadId }]);
    });

    it("tells it once about a saved prompt whose stream then fails", async () => {
        failStream = true;

        await expect(start({ model: A })).rejects.toThrow("stream write failed");
        expect(afterMessageCalls()).toStrictEqual([{ threadId }]);
    });

    it("does not fail the send when that call fails", async () => {
        failAfterMessage = true;

        const warn = vi.spyOn(chatLogger, "warn").mockImplementation(() => undefined);
        const response = await start({ model: A });

        // The failure itself is left on the record, then retried.
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("retrying shortly"), expect.objectContaining({ message: "afterOwnerMessage failed" }));
        warn.mockRestore();

        expect(response.status).toBe(200);
        expect(afterMessageCalls()).toHaveLength(1);
        // Tried once more shortly, with the same args.
        expect(scheduled.filter((job) => job.delayMs > 0).map((job) => job.args)).toStrictEqual([{ threadId }]);
    });
});

describe("/chat/start reads the document settings only for a message with a document", () => {
    const DOC = "0193c1b2-7d1e-7a3c-9f00-0000000000d1";
    const PICTURE = "0193c1b2-7d1e-7a3c-9f00-0000000000d2";
    /** Small enough that a long document is cut for it, and not for `A`. */
    const SMALL = "openai/gpt-5-nano";
    const WORDS = 300_000;

    const document = () => {
        return {
            extractedChars: WORDS,
            extractedText: "~".repeat(WORDS),
            extractionStatus: "done",
            filename: "report.txt",
            hash: "h",
            mediaType: "text/plain",
            storageId: "agent-files/report",
        };
    };

    /** The longest run of the document's text in what the send saved. */
    const savedDocumentLength = (): number => Math.max(0, ...(JSON.stringify(savedPrompts).match(/~+/gu) ?? []).map((text) => text.length));

    it.each([
        ["a new chat", { threadId: undefined }],
        ["an existing chat", {}],
    ])("asks for no preferences for a plain text send in %s", async (_name, body) => {
        const response = await start(body);

        expect(response.status).toBe(200);
        expect(preferenceQueries).toStrictEqual([]);
    });

    it("asks for no preferences for a guest's plain text send", async () => {
        caller.isAnonymous = true;

        const response = await start({});

        expect(response.status).toBe(200);
        expect(preferenceQueries).toStrictEqual([]);
    });

    it("asks for no preferences for a send with an image only, and still saves the image", async () => {
        fileRows[PICTURE] = { filename: "p.png", hash: "h", mediaType: "image/png", storageId: "agent-files/p" };

        const response = await start({ fileIds: [PICTURE] });

        expect(response.status).toBe(200);
        expect(preferenceQueries).toStrictEqual([]);
        expect(JSON.stringify(savedPrompts)).toContain("image/png");
    });

    it("asks once, for the chat, for a send with a document, and sizes it under the user's backup models", async () => {
        fileRows[DOC] = document();

        await start({ fileIds: [DOC] });

        expect(preferenceQueries).toStrictEqual([{ threadId, userId: OWNER }]);
        // Whole under the model's own window.
        expect(savedDocumentLength()).toBe(WORDS);

        savedPrompts.length = 0;
        preferenceQueries = [];
        preferencesAnswer = { backupModels: [SMALL] };

        await start({ fileIds: [DOC] });

        expect(preferenceQueries).toHaveLength(1);
        expect(savedDocumentLength()).toBeGreaterThan(0);
        expect(savedDocumentLength()).toBeLessThanOrEqual(documentBudgetBytes(A, { backupModelIds: [SMALL] }));
        expect(savedDocumentLength()).toBeLessThan(WORDS);
    });

    it("sizes a document sent with a model switch by the model the chat now runs on", async () => {
        fileRows[DOC] = document();
        await switchTo(SMALL);

        await start({ fileIds: [DOC], model: A });

        expect(preferenceQueries).toHaveLength(1);
        expect(savedDocumentLength()).toBeGreaterThan(0);
        expect(savedDocumentLength()).toBeLessThanOrEqual(documentBudgetBytes(SMALL));
        expect(savedDocumentLength()).toBeLessThan(WORDS);
    });

    it("still saves the document when the preferences cannot be read", async () => {
        fileRows[DOC] = document();
        preferencesAnswer = new Error("preferences unavailable");

        const warn = vi.spyOn(chatLogger, "warn").mockImplementation(() => undefined);
        const response = await start({ fileIds: [DOC] });

        warn.mockRestore();

        expect(response.status).toBe(200);
        expect(preferenceQueries).toHaveLength(1);
        expect(savedDocumentLength()).toBe(WORDS);
    });
});
