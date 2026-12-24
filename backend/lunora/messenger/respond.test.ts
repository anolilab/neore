/**
 * The reply action with tools on and off. The agent run, the platform adapters'
 * network calls and storage are faked; the tool plan, the billing charge, the
 * media routing (`lib/platform-media.ts`) and the reply windows are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../test/registered-api";

import { memoryLogger } from "../lib/logger";
import { MEMORY_OFF_DIGEST } from "../memory/export-format";
import { MEMORY_DIGEST_FAILED_NOTICE } from "./lib/memory-command";
import { AI_DISCLOSURE } from "./lib/pairing";
import { MESSENGER_MEDIA_MODEL, MESSENGER_TOOL_REPLY_MAX_STEPS, MESSENGER_TOOL_SYSTEM } from "./lib/reply-tools";

// A reference is read as its dispatch key, which the fake ctx below switches on.
// The thread's space is not what this file tests: a personal one, so no organization's model list is read.
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("../_generated/api", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));
vi.mock("../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

const state = vi.hoisted(() => {
    return {
        afterRun: undefined as (() => void) | undefined,
        charge: "charged" as "charged" | "limit" | "unavailable",
        /** Whether this chat has already been told its replies come from an AI. */
        disclosed: false,
        /** Discord and Slack: `true` delivered, `false` refused. */
        discord: true,
        /** The connection row the digest re-reads; `null` when it is gone. */
        memoryConnection: null as Record<string, unknown> | null,
        /** Set: the connection row every read after the first one returns. */
        memoryConnectionAfterFirstRead: undefined as Record<string, unknown> | null | undefined,
        memoryEnabled: true,
        /** Set: the memory page read throws it. */
        memoryReadError: undefined as Error | undefined,
        /** The rows the memory page answers with, and the users it was asked for. */
        memoryReads: [] as string[],
        memoryRows: [] as Record<string, unknown>[],
        /** What Telegram was asked to list in a chat's menu, and whether it takes it or the call throws. */
        menuOk: true,
        menus: [] as { chatId: string; commands: string[]; token: string }[],
        menuThrows: false,
        mutations: [] as { args: unknown; path: string }[],
        noticeDue: true,
        /** Runs when the bot keys are read: a pairing reset that lands during that read. */
        onKeyRead: undefined as (() => void) | undefined,
        paused: false,
        /** Set: releasing the marker throws it. */
        releaseError: undefined as Error | undefined,
        replyFiles: [] as { filename?: string; key: string; mediaType: string }[],
        /** The marker `claimKeyFenced` hands the run: its `claimedAt`, or `null` when another run holds the chat. */
        runClaim: 1234 as number | null,
        runs: [] as Record<string, unknown>[],
        sentMedia: [] as { chatId: string; mediaType: string; platform: string }[],
        sentText: [] as { chatId: string; platform: string; text: string }[],
        setting: null as { enabled: boolean; groups?: string[] } | null,
        settingArgs: [] as unknown[],
        slack: true,
        /** Whether `/stop` has been asked, and what each read of it was asked about. */
        stopped: false,
        stopReads: [] as unknown[],
        /** Telegram's send result: `true` delivered, `false` refused, `"throw"` a network error. */
        telegram: true as boolean | "throw",
    };
});

vi.mock("../chat/lib/headless-run", () => {
    return {
        runHeadlessAgent: async (_ctx: unknown, options: Record<string, unknown>) => {
            state.runs.push(options);
            state.afterRun?.();

            return { text: "Here is your picture.", threadId: "thread-1" };
        },
    };
});

vi.mock("./platforms/discord", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./platforms/discord")>()),
        sendDiscordMessage: async (_token: string, chatId: string, text: string) => {
            state.sentText.push({ chatId, platform: "discord", text });

            return state.discord;
        },
    };
});

vi.mock("./platforms/slack", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./platforms/slack")>()),
        sendSlackMessage: async (_token: string, chatId: string, text: string) => {
            state.sentText.push({ chatId, platform: "slack", text });

            return state.slack;
        },
    };
});

vi.mock("./platforms/telegram", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./platforms/telegram")>()),
        sendTelegramMedia: async (_token: string, chatId: string, file: { mediaType: string }) => {
            state.sentMedia.push({ chatId, mediaType: file.mediaType, platform: "telegram" });

            return "sent";
        },
        sendTelegramMessage: async (_token: string, chatId: string, text: string) => {
            state.sentText.push({ chatId, platform: "telegram", text });

            if (state.telegram === "throw") {
                throw new Error("network");
            }

            return state.telegram;
        },
        setTelegramCommands: async (token: string, chatId: string, commands: { command: string }[]) => {
            state.menus.push({ chatId, commands: commands.map((entry) => entry.command), token });

            if (state.menuThrows) {
                throw new Error("telegram is unreachable");
            }

            return state.menuOk;
        },
    };
});

vi.mock("./platforms/whatsapp", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./platforms/whatsapp")>()),
        sendWhatsAppMedia: async (_token: string, _phone: string, chatId: string, file: { mediaType: string }) => {
            state.sentMedia.push({ chatId, mediaType: file.mediaType, platform: "whatsapp" });

            return "sent";
        },
        sendWhatsAppMessage: async (_token: string, _phone: string, chatId: string, text: string) => {
            state.sentText.push({ chatId, platform: "whatsapp", text });

            return "sent";
        },
    };
});

vi.mock("./platforms/wechat", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./platforms/wechat")>()),
        sendWeChatMedia: async (_credentials: unknown, chatId: string, file: { mediaType: string }) => {
            state.sentMedia.push({ chatId, mediaType: file.mediaType, platform: "wechat" });

            return "sent";
        },
        sendWeChatMessage: async (_credentials: unknown, chatId: string, text: string) => {
            state.sentText.push({ chatId, platform: "wechat", text });

            return "sent";
        },
    };
});

vi.mock("../lib/storage-read", () => {
    return {
        readStoredObject: async () => {
            return { bytes: new Uint8Array([137, 80, 78, 71]).buffer };
        },
        signedReadUrl: async (_storage: unknown, key: string) => `https://signed.example/${key}`,
    };
});

const { answerChatCommand, answerMemoryCommand, memoryDigestText, registerCommandMenu, respondToInbound } = await import("./respond");

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

const KEYS = {
    discord_bot_token: "dc",
    slack_bot_token: "sl",
    telegram_bot_token: "tg",
    wechat_app_id: "wx",
    wechat_app_secret: "wx-secret",
    whatsapp_access_token: "wa",
    whatsapp_phone_number_id: "phone",
};

const ctx = () =>
    ({
        runMutation: async (path: string, args: unknown) => {
            state.mutations.push({ args, path });

            switch (path) {
                case "lib_claim_once:claimKeyFenced": {
                    return state.runClaim;
                }
                case "lib_claim_once:releaseKey": {
                    if (state.releaseError) {
                        throw state.releaseError;
                    }

                    return null;
                }
                case "messenger_functions:chargeReplyToolRound": {
                    return state.charge;
                }
                case "messenger_functions:claimPausedNotice": {
                    return state.noticeDue;
                }
                case "messenger_functions:claimThreadReply": {
                    return { claimed: true, newestUserMessageId: "message-9" };
                }
                case "messenger_functions:markAiDisclosed": {
                    return null;
                }
                default: {
                    return null;
                }
            }
        },
        runQuery: async (path: string, args: unknown) => {
            switch (path) {
                case "auth_functions:getAgentModulePreferencesQuery": {
                    return {};
                }
                case "auth_functions:getDecryptedMessengerKeysQuery": {
                    state.onKeyRead?.();

                    return KEYS;
                }
                case "auth_functions:getUserRunPlanQuery": {
                    return null;
                }
                case "chat_pause_scope:pauseScopeForSend": {
                    return { ownThread: true, ...(state.paused && { scope: "all", since: 1 }) };
                }
                case "memory_functions:getUserTimeZone": {
                    return null;
                }
                case "memory_functions:isMemoryEnabled": {
                    return state.memoryEnabled;
                }
                case "memory_markdown_export:readHiddenSourceThreads": {
                    return (args as { threadIds: string[] }).threadIds.filter((id) => id.startsWith("locked"));
                }
                case "memory_markdown_export:readMemoryExportPage": {
                    state.memoryReads.push((args as { userId: string }).userId);

                    if (state.memoryReadError) {
                        throw state.memoryReadError;
                    }

                    return { cursor: null, isDone: true, rows: state.memoryRows };
                }
                case "memory_markdown_export:resolveMemoryBotLabels": {
                    return (args as { botIds: string[] }).botIds.map((botId) => {
                        return { botId, kind: "named", name: "Helper" };
                    });
                }
                case "messenger_functions:aiDisclosureSent": {
                    return state.disclosed;
                }
                case "messenger_functions:getConnectionById": {
                    const connection = state.memoryConnection;

                    // The first read is the pre-check; from then on the row may have changed meanwhile.
                    if (state.memoryConnectionAfterFirstRead !== undefined) {
                        state.memoryConnection = state.memoryConnectionAfterFirstRead;
                    }

                    return connection;
                }
                case "messenger_functions:getReplyToolSetting": {
                    state.settingArgs.push(args);

                    return state.setting;
                }
                case "messenger_functions:listReplyMedia": {
                    return state.replyFiles;
                }
                case "messenger_functions:stopRequested": {
                    state.stopReads.push(args);

                    return state.stopped;
                }
                case "messenger_functions:threadRecentMedia": {
                    return "none";
                }
                default: {
                    throw new Error(`unexpected query ${path}`);
                }
            }
        },
        storage: {},
    }) as never;

const respond = async (fields: { inboundAt?: number; platform?: string } = {}) =>
    await respondToInbound(ctx(), {
        inboundAt: fields.inboundAt ?? NOW - 1000,
        platform: fields.platform ?? "telegram",
        platformChatId: "chat-1",
        threadId: "thread-1" as never,
        userId: "owner",
    });

const mutationPaths = () => state.mutations.map((entry) => entry.path);

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    state.afterRun = undefined;
    state.charge = "charged";
    state.disclosed = true;
    state.memoryConnection = { platform: "telegram", platformChatId: "chat-1", platformUserId: "contact-1", status: "active", userId: "owner" };
    state.memoryConnectionAfterFirstRead = undefined;
    state.onKeyRead = undefined;
    state.memoryEnabled = true;
    state.memoryReadError = undefined;
    state.memoryReads = [];
    state.noticeDue = true;
    state.paused = false;
    state.memoryRows = [{ lastConfirmedAt: NOW, memory: "Likes tea", pinned: false, type: "preference" }];
    state.mutations = [];
    state.telegram = true;
    state.discord = true;
    state.slack = true;
    state.replyFiles = [{ filename: "cat.png", key: "agent-files/cat", mediaType: "image/png" }];
    state.runs = [];
    state.sentMedia = [];
    state.sentText = [];
    state.menuOk = true;
    state.menuThrows = false;
    state.menus = [];
    state.releaseError = undefined;
    state.runClaim = 1234;
    state.setting = null;
    state.settingArgs = [];
    state.stopped = false;
    state.stopReads = [];
});

afterEach(() => {
    vi.useRealTimers();
});

describe("messenger replies without tools", () => {
    it("run text-only on the default model, uncharged, and send no files", async () => {
        await respond();

        expect(state.runs).toHaveLength(1);
        expect(state.runs[0]).toMatchObject({ maxSteps: 3, memory: false, personalization: "none", tools: "none" });
        expect(state.runs[0]!.model).not.toBe(MESSENGER_MEDIA_MODEL);
        expect(state.runs[0]!.toolAllowlist).toBeUndefined();
        expect(mutationPaths()).not.toContain("messenger_functions:chargeReplyToolRound");
        expect(state.sentText).toStrictEqual([{ chatId: "chat-1", platform: "telegram", text: "Here is your picture." }]);
        expect(state.sentMedia).toStrictEqual([]);
    });

    it("stay text-only when the owner enabled tools but picked no group", async () => {
        state.setting = { enabled: true, groups: [] };

        await respond();

        expect(state.runs[0]).toMatchObject({ tools: "none" });
        expect(mutationPaths()).not.toContain("messenger_functions:chargeReplyToolRound");
    });
});

describe("messenger replies with tools", () => {
    it("run headless on the tool model, narrowed to the picked groups, capped and charged once", async () => {
        state.setting = { enabled: true, groups: ["webSearch", "dateTime"] };

        await respond();

        expect(state.runs[0]).toMatchObject({
            maxSteps: MESSENGER_TOOL_REPLY_MAX_STEPS,
            memory: false,
            model: MESSENGER_MEDIA_MODEL,
            personalization: "none",
            system: MESSENGER_TOOL_SYSTEM,
            toolAllowlist: ["webSearch", "dateTime"],
            toolAllowlistKeepsMcp: false,
            // Headless: the owner's `ask` tools are dropped by the permission layer.
            tools: "headless",
            userId: "owner",
        });
        expect(state.mutations.filter((entry) => entry.path === "messenger_functions:chargeReplyToolRound")).toStrictEqual([
            { args: { userId: "owner" }, path: "messenger_functions:chargeReplyToolRound" },
        ]);
    });

    it("read the setting by thread and owner only — never from the message", async () => {
        state.setting = { enabled: true };

        await respond();

        expect(state.settingArgs).toStrictEqual([{ threadId: "thread-1", userId: "owner" }]);
    });

    it("upload a generated image through the platform adapter after the text", async () => {
        state.setting = { enabled: true, groups: ["webSearch"] };

        await respond();

        expect(state.sentText.map((entry) => entry.text)).toStrictEqual(["Here is your picture."]);
        expect(state.sentMedia).toStrictEqual([{ chatId: "chat-1", mediaType: "image/png", platform: "telegram" }]);
    });

    it.each(["limit", "unavailable"] as const)("answer text-only when the round is refused (%s)", async (charge) => {
        state.setting = { enabled: true };
        state.charge = charge;

        await respond();

        expect(state.runs[0]).toMatchObject({ tools: "none" });
        expect(state.sentText).toHaveLength(1);
        expect(state.sentMedia).toStrictEqual([]);
    });
});

describe("AI disclosure", () => {
    it("prepends the disclosure to a chat's first reply, in the same message", async () => {
        state.disclosed = false;

        await respond();

        expect(state.sentText).toStrictEqual([{ chatId: "chat-1", platform: "telegram", text: `${AI_DISCLOSURE}\n\nHere is your picture.` }]);
    });

    it("records the disclosure for the thread's owner once the reply is delivered", async () => {
        state.disclosed = false;

        await respond();

        expect(state.mutations.filter((entry) => entry.path === "messenger_functions:markAiDisclosed")).toStrictEqual([
            { args: { threadId: "thread-1", userId: "owner" }, path: "messenger_functions:markAiDisclosed" },
        ]);
    });

    it("leaves later replies unchanged once the chat has been told", async () => {
        state.disclosed = true;

        await respond();

        expect(state.sentText.map((sent) => sent.text)).toStrictEqual(["Here is your picture."]);
        expect(mutationPaths()).not.toContain("messenger_functions:markAiDisclosed");
    });

    it.each(["telegram", "discord", "slack"] as const)("does not record the disclosure when %s refuses the send", async (platform) => {
        state.disclosed = false;

        if (platform === "telegram") {
            state.telegram = false;
        } else {
            state[platform] = false;
        }

        await respond({ platform });

        expect(mutationPaths()).not.toContain("messenger_functions:markAiDisclosed");
    });

    it("does not record the disclosure when the send throws", async () => {
        state.disclosed = false;
        state.telegram = "throw";

        await respond();

        expect(mutationPaths()).not.toContain("messenger_functions:markAiDisclosed");
    });

    it("does not record the disclosure when the reply window has closed, so the next reply still discloses", async () => {
        state.disclosed = false;

        await respond({ inboundAt: NOW - 25 * HOUR, platform: "whatsapp" });

        expect(mutationPaths()).not.toContain("messenger_functions:markAiDisclosed");
    });
});

describe("reply windows", () => {
    it("run nothing and charge nothing once WhatsApp's 24h window has closed", async () => {
        state.setting = { enabled: true };

        await respond({ inboundAt: NOW - 25 * HOUR, platform: "whatsapp" });

        expect(state.runs).toStrictEqual([]);
        expect(mutationPaths()).toStrictEqual(["messenger_functions:saveMessengerNotice"]);
        expect(state.sentText).toStrictEqual([]);
    });

    it("send no files when the window closed while the tools ran", async () => {
        state.setting = { enabled: true };
        state.afterRun = () => {
            vi.setSystemTime(NOW + 2 * HOUR);
        };

        await respond({ inboundAt: NOW - 23 * HOUR, platform: "whatsapp" });

        expect(state.sentMedia).toStrictEqual([]);
        expect(mutationPaths()).toContain("messenger_functions:saveMessengerNotice");
    });

    it("still upload within WeChat's 48h window, past WhatsApp's 24h", async () => {
        state.setting = { enabled: true, groups: ["webSearch"] };

        await respond({ inboundAt: NOW - 30 * HOUR, platform: "wechat" });

        expect(state.runs).toHaveLength(1);
        expect(state.sentMedia).toStrictEqual([{ chatId: "chat-1", mediaType: "image/png", platform: "wechat" }]);
    });
});

describe("/memory digest", () => {
    it("lists only the owner's memories with their labels, or says memory is off without reading any", async () => {
        state.memoryRows.push({ botId: "bot-1", lastConfirmedAt: NOW, memory: "Prefers short answers", pinned: true, type: "preference" });

        const digest = await memoryDigestText(ctx(), "owner", "telegram");

        expect(digest).toContain("📌 Prefers short answers — learned in chat · bot “Helper”");
        expect(digest).toContain("• Likes tea — learned in chat · all chats");
        expect(state.memoryReads).toStrictEqual(["owner"]);

        state.memoryEnabled = false;
        state.memoryReads = [];

        expect(await memoryDigestText(ctx(), "owner", "telegram")).toBe(MEMORY_OFF_DIGEST);
        expect(state.memoryReads).toStrictEqual([]);
    });

    it("leaves out a memory from a locked chat and keeps one from an open chat", async () => {
        state.memoryRows = [
            { lastConfirmedAt: NOW, memory: "said in a locked chat", pinned: false, sourceThreadId: "locked-1", type: "context" },
            { lastConfirmedAt: NOW, memory: "said in an open chat", pinned: false, sourceThreadId: "open-1", type: "context" },
        ];

        const digest = await memoryDigestText(ctx(), "owner", "telegram");

        expect(digest).not.toContain("said in a locked chat");
        expect(digest).toContain("• said in an open chat");
        expect(digest).toContain("Some memories from locked chats are hidden here.");
    });

    it("fits WeChat's 600-character message, pointer kept", async () => {
        state.memoryRows = Array.from({ length: 30 }, (_, index) => {
            return { lastConfirmedAt: NOW - index, memory: `${String(index)} ${"x".repeat(150)}`, pinned: false, type: "context" };
        });

        const wechat = await memoryDigestText(ctx(), "owner", "wechat");
        const telegram = await memoryDigestText(ctx(), "owner", "telegram");

        expect(wechat.length).toBeLessThanOrEqual(600);
        expect(wechat.endsWith("Download memories.")).toBe(true);
        expect(telegram.length).toBeGreaterThan(600);
    });
});

describe("/memory answer", () => {
    const answer = async () =>
        await answerMemoryCommand(ctx(), {
            connectionId: "connection-1" as never,
            inboundAt: NOW - 1000,
            platform: "telegram",
            platformChatId: "chat-1",
            platformUserId: "contact-1",
            userId: "owner",
        });

    it("sends the owner's digest while the pairing is the one it was queued with", async () => {
        await answer();

        expect(state.sentText).toStrictEqual([{ chatId: "chat-1", platform: "telegram", text: expect.stringContaining("• Likes tea") }]);
    });

    it.each([
        ["unpaired", { platformUserId: undefined }],
        ["paired to another contact", { platformUserId: "contact-2" }],
        ["paired in another chat", { platformChatId: "chat-2" }],
        ["paused", { status: "paused" }],
    ])("reads and sends nothing once the connection is %s", async (_case, change) => {
        state.memoryConnection = { ...state.memoryConnection, ...change };

        await answer();

        expect(state.memoryReads).toStrictEqual([]);
        expect(state.sentText).toStrictEqual([]);
    });

    it("sends nothing when the pairing changed while the digest was built", async () => {
        state.memoryConnectionAfterFirstRead = { ...state.memoryConnection, platformUserId: "contact-2" };

        await answer();

        expect(state.memoryReads).toStrictEqual(["owner"]);
        expect(state.sentText).toStrictEqual([]);
    });

    it("tells the owner to try again when the read fails, and logs its cause without its text", async () => {
        const logged = vi.spyOn(memoryLogger, "error").mockImplementation(() => {});

        state.memoryReadError = Object.assign(new Error("Likes tea is in this message"), { code: "TRANSACTION_LIMIT_EXCEEDED" });

        await answer();

        expect(state.sentText).toStrictEqual([{ chatId: "chat-1", platform: "telegram", text: MEMORY_DIGEST_FAILED_NOTICE }]);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("memory_digest"), { code: "TRANSACTION_LIMIT_EXCEEDED", name: "Error" });
        logged.mockRestore();
    });
});

describe("/help and /status answers", () => {
    const answerCommand = async (
        command: "help" | "new" | "status" | "stop",
        fields: { direct?: boolean; directUnknown?: boolean; inboundAt?: number; platform?: string; platformChatId?: string; text?: string } = {},
    ) => {
        if (fields.platform !== undefined) {
            state.memoryConnection = { ...state.memoryConnection, platform: fields.platform };
        }

        await answerChatCommand(ctx(), {
            command,
            connectionId: "connection-1" as never,
            direct: fields.direct ?? true,
            ...(fields.directUnknown !== undefined && { directUnknown: fields.directUnknown }),
            ...(fields.text !== undefined && { text: fields.text }),
            inboundAt: fields.inboundAt ?? NOW - 1000,
            platform: fields.platform ?? "telegram",
            platformChatId: fields.platformChatId ?? "chat-1",
            platformUserId: "contact-1",
            userId: "owner",
        });
    };
    const pairedElsewhere = () => {
        state.memoryConnection = { ...state.memoryConnection, platformChatId: "chat-9" };
    };

    it("sends /help to the paired contact in any chat, and /status in the paired one-to-one chat", async () => {
        await answerCommand("help", { direct: false, platformChatId: "group-1" });

        expect(state.sentText).toStrictEqual([{ chatId: "group-1", platform: "telegram", text: expect.stringContaining("/status") }]);

        await answerCommand("status");

        expect(state.sentText.at(-1)).toStrictEqual({ chatId: "chat-1", platform: "telegram", text: expect.stringContaining("Tools: off") });
    });

    it.each([
        ["a group", { direct: false, platformChatId: "group-1" }, "Send /status in your direct chat with this bot"],
        ["a Discord message that names no chat type", { direct: false, directUnknown: true, platform: "discord" }, "On Discord, /status isn't available"],
        ["a direct chat that is not the paired one", { direct: true, platformChatId: "chat-2" }, "paired in a different chat"],
    ])("tells where /status works instead of showing it in %s", async (_case, fields, notice) => {
        await answerCommand("status", fields);

        expect(state.sentText).toStrictEqual([expect.objectContaining({ text: expect.stringContaining(notice) })]);
    });

    it("names the bare `status` to Slack, which takes a typed slash for itself", async () => {
        state.memoryConnection = { ...state.memoryConnection, platform: "slack" };

        await answerCommand("status", { direct: false, platform: "slack" });

        expect(state.sentText).toStrictEqual([{ chatId: "chat-1", platform: "slack", text: expect.stringContaining("Send status in your direct chat") }]);
    });

    it.each([
        ["off", { enabled: false, groups: ["webSearch"] }, "Tools: off"],
        ["on with no group left", { enabled: true, groups: [] }, "Tools: off"],
        ["on with every group", { enabled: true }, "Tools: on (web search, reading links, code, knowledge, date and time, connectors)"],
        ["on with some groups, in the usual order", { enabled: true, groups: ["knowledge", "webSearch", "nonsense"] }, "Tools: on (web search, knowledge)"],
    ])("reads the tool setting from the connection row: %s", async (_case, replyTools, line) => {
        state.memoryConnection = { ...state.memoryConnection, replyTools };

        await answerCommand("status");

        expect(state.sentText.map((entry) => entry.text.split("\n", 1)[0])).toStrictEqual([line]);
        // Reading the setting costs nothing: no headless round is charged and no thread is looked up.
        expect(state.mutations).toStrictEqual([]);
        expect(state.settingArgs).toStrictEqual([]);
    });

    it("lets a failed send of /new's answer reach the scheduler, which tries it again, and swallows one of /help", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        state.telegram = "throw";

        await expect(answerCommand("new", { text: "Started a new conversation." })).rejects.toThrow("was not sent");
        await expect(answerCommand("help")).resolves.toBeUndefined();

        // A refusal the platform answers with (not a throw) is retried the same way.
        state.telegram = false;

        await expect(answerCommand("new", { text: "Started a new conversation." })).rejects.toThrow("was not sent");
        await expect(answerCommand("help")).resolves.toBeUndefined();

        logged.mockRestore();
    });

    it("lets a failed send of /stop's answer reach the scheduler, as /new's", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        state.telegram = "throw";

        await expect(answerCommand("stop", { text: "Nothing is running." })).rejects.toThrow("The answer to /stop was not sent");

        logged.mockRestore();
    });

    it("sends Slack the note that the slash is optional, and Telegram not", async () => {
        state.memoryConnection = { ...state.memoryConnection, platform: "slack" };
        await answerCommand("help", { platform: "slack" });
        state.memoryConnection = { ...state.memoryConnection, platform: "telegram" };
        await answerCommand("help");

        expect(state.sentText[0]!.text).toContain("the slash is optional");
        expect(state.sentText[1]!.text).not.toContain("optional");
    });

    it.each(["help", "status"] as const)("sends %s nothing once the connection is unpaired, paired to another contact, or paused", async (command) => {
        for (const change of [{ platformUserId: undefined }, { platformUserId: "contact-2" }, { status: "paused" }]) {
            state.memoryConnection = { ...state.memoryConnection, ...change };
            await answerCommand(command);
            state.memoryConnection = { platform: "telegram", platformChatId: "chat-1", platformUserId: "contact-1", status: "active", userId: "owner" };
        }

        state.memoryConnection = null;
        await answerCommand(command);

        expect(state.sentText).toStrictEqual([]);
    });

    it.each([
        ["/help", "help", {}],
        ["/status", "status", {}],
        ["the out-of-chat /status notice", "status", { direct: false, platformChatId: "group-1" }],
    ] as const)("sends %s nothing when the pairing is reset or moved while the keys are read", async (_case, command, fields) => {
        state.onKeyRead = pairedElsewhere;

        await answerCommand(command, fields);

        expect(state.sentText).toStrictEqual([]);
    });

    it("sends /memory nothing when the pairing is reset while the keys are read", async () => {
        state.onKeyRead = pairedElsewhere;

        await answerMemoryCommand(ctx(), {
            connectionId: "connection-1" as never,
            inboundAt: NOW - 1000,
            platform: "telegram",
            platformChatId: "chat-1",
            platformUserId: "contact-1",
            userId: "owner",
        });

        expect(state.sentText).toStrictEqual([]);
    });

    it("sends the answer the webhook decided for /new, in any chat, and runs no reset itself", async () => {
        await answerCommand("new", { direct: false, platformChatId: "group-1", text: "Started a new conversation." });

        expect(state.sentText).toStrictEqual([{ chatId: "group-1", platform: "telegram", text: "Started a new conversation." }]);
        expect(state.mutations).toStrictEqual([]);
    });

    it("sends nothing for a /new that has no answer to give", async () => {
        await answerCommand("new");

        expect(state.sentText).toStrictEqual([]);
    });

    it.each([
        ["unpaired", { platformUserId: undefined }],
        ["paired to another contact", { platformUserId: "contact-2" }],
        ["paused", { status: "paused" }],
    ])("sends the /new answer nowhere once the connection is %s", async (_case, change) => {
        state.memoryConnection = { ...state.memoryConnection, ...change };

        await answerCommand("new", { text: "Started a new conversation." });

        expect(state.sentText).toStrictEqual([]);
    });

    it("sends the /new answer nowhere once the pairing moved while the keys were read", async () => {
        state.onKeyRead = pairedElsewhere;

        await answerCommand("new", { text: "Started a new conversation." });

        expect(state.sentText).toStrictEqual([]);
    });

    it("sends nothing after WhatsApp's reply window closed", async () => {
        state.memoryConnection = { ...state.memoryConnection, platform: "whatsapp" };

        await answerCommand("help", { inboundAt: NOW - 25 * HOUR, platform: "whatsapp" });

        expect(state.sentText).toStrictEqual([]);
    });
});

describe("/stop of a reply being written", () => {
    const marker = { key: "thread-1", scope: "messenger-run" };

    it("takes the run marker before the model is called, gives the run a way to ask for a stop, and releases the marker after the send", async () => {
        await respond();

        expect(mutationPaths().filter((path) => path.startsWith("lib_claim_once"))).toStrictEqual([
            "lib_claim_once:claimKeyFenced",
            "lib_claim_once:releaseKey",
        ]);
        expect(state.mutations.find((entry) => entry.path === "lib_claim_once:claimKeyFenced")?.args).toMatchObject({
            ...marker,
            ttlMs: 10 * 60 * 1000,
            userId: "owner",
        });
        expect(state.mutations.find((entry) => entry.path === "lib_claim_once:releaseKey")?.args).toStrictEqual({ ...marker, claimedAt: 1234 });
        expect(state.sentText).toHaveLength(1);

        // The run asks between its steps: the stop is looked up by this run's marker and by the message the reply answers.
        state.stopReads = [];

        expect(await (state.runs[0]!.shouldStop as () => Promise<boolean>)()).toBe(false);
        expect(state.stopReads).toStrictEqual([{ newestUserMessageId: "message-9", runClaimedAt: 1234, threadId: "thread-1" }]);
    });

    it("runs no model and sends nothing when the stop came before the reply started, and still frees the marker", async () => {
        state.stopped = true;

        await respond();

        expect(state.runs).toStrictEqual([]);
        expect(state.sentText).toStrictEqual([]);
        expect(mutationPaths()).toContain("lib_claim_once:releaseKey");
    });

    it("does not send the reply of a run that was stopped while it was running, and does not tell the owner it failed", async () => {
        state.afterRun = () => {
            state.stopped = true;
        };

        await respond();

        expect(state.runs).toHaveLength(1);
        expect(state.sentText).toStrictEqual([]);
        expect(mutationPaths()).toContain("lib_claim_once:releaseKey");
    });

    it("says nothing of an error when a run that was stopped then throws", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        state.afterRun = () => {
            state.stopped = true;

            throw new Error("the run was cut");
        };

        await respond();

        expect(state.sentText).toStrictEqual([]);
        expect(logged).not.toHaveBeenCalled();

        logged.mockRestore();
    });

    it("still tells the owner a run that failed on its own went wrong", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        state.afterRun = () => {
            throw new Error("the model failed");
        };

        await respond();

        expect(state.sentText).toStrictEqual([{ chatId: "chat-1", platform: "telegram", text: expect.stringContaining("encountered an error") }]);
        expect(mutationPaths()).toContain("lib_claim_once:releaseKey");

        logged.mockRestore();
    });

    it("answers anyway when another run holds the chat's marker, and releases nothing it does not own", async () => {
        state.runClaim = null;

        await respond();

        expect(state.sentText).toHaveLength(1);
        expect(mutationPaths()).not.toContain("lib_claim_once:releaseKey");

        // Only a stop sent before this reply started can apply to it: it has no run of its own to name.
        state.stopReads = [];

        await (state.runs[0]!.shouldStop as () => Promise<boolean>)();

        expect(state.stopReads).toStrictEqual([{ newestUserMessageId: "message-9", threadId: "thread-1" }]);
    });

    it("keeps a reply that was made when releasing the marker fails", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        state.releaseError = new Error("release failed");

        await respond();

        expect(state.sentText).toStrictEqual([{ chatId: "chat-1", platform: "telegram", text: "Here is your picture." }]);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("run marker"), expect.any(Error));

        logged.mockRestore();
    });
});

describe("Telegram command menu", () => {
    const args = { connectionId: "connection-1" as never, platform: "telegram", platformChatId: "chat-1", platformUserId: "contact-1", userId: "owner" };

    it("lists the commands in the paired chat's menu", async () => {
        await registerCommandMenu(ctx(), args);

        expect(state.menus).toStrictEqual([{ chatId: "chat-1", commands: ["help", "new", "stop", "status", "memory"], token: "tg" }]);
    });

    it("sets nothing for another platform, a connection that moved to another contact or chat, or one that is gone", async () => {
        // A Slack connection paired as a Slack contact is not a Telegram chat, whatever the bot keys hold.
        state.memoryConnection = { ...state.memoryConnection, platform: "slack" };
        await registerCommandMenu(ctx(), { ...args, platform: "slack" });
        state.memoryConnection = { platform: "telegram", platformChatId: "chat-1", platformUserId: "contact-1", status: "active", userId: "owner" };
        await registerCommandMenu(ctx(), { ...args, platformUserId: "someone-else" });
        await registerCommandMenu(ctx(), { ...args, platformChatId: "chat-9" });
        state.memoryConnection = null;
        await registerCommandMenu(ctx(), args);

        expect(state.menus).toStrictEqual([]);
    });

    it("sets nothing when the pairing is reset while the bot keys are read", async () => {
        state.onKeyRead = () => {
            state.memoryConnection = { ...state.memoryConnection, platformUserId: undefined };
        };

        await registerCommandMenu(ctx(), args);

        expect(state.menus).toStrictEqual([]);
    });

    it("logs a refusal or a failed call, and neither throws", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        state.menuOk = false;
        await expect(registerCommandMenu(ctx(), args)).resolves.toBeUndefined();
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("did not take the command menu"));

        state.menuThrows = true;
        await expect(registerCommandMenu(ctx(), args)).resolves.toBeUndefined();
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("Failed to set the Telegram command menu"), expect.anything());

        logged.mockRestore();
    });
});

describe("messenger while paused", () => {
    it("says so once and runs nothing", async () => {
        state.paused = true;

        await respond();

        expect(state.sentText).toHaveLength(1);
        expect(state.runs).toHaveLength(0);
        expect(mutationPaths()).not.toContain("messenger_functions:claimThreadReply");

        state.noticeDue = false;
        await respond();

        expect(state.sentText).toHaveLength(1);
    });
});
