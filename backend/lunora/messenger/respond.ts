/**
 * Messenger AI response generator.
 *
 * Internal action that generates an AI response for a messenger thread
 * and sends it back to the platform: a headless run (`runHeadlessAgent`,
 * non-streaming, since messenger platforms don't support SSE) continuing the
 * messenger thread.
 *
 * A media message arrives here saved `pending` (the webhook reserved its place
 * in the thread): its attachments are downloaded, stored and transcribed first
 * (`messenger/media.ts`), and the row is completed with them. A burst of
 * messages gets one reply (`messenger_functions.claimThreadReply`), and none
 * while a media message is still pending — its own action answers once the
 * media is in, so "photo, then text" is one reply that sees the photo.
 *
 * Replies are text-only unless the owner enabled tools on the connection
 * (`lib/reply-tools.ts`): then the run gets the picked groups, is charged as one
 * headless round, and the images and files it produced are uploaded after the
 * text (`sendReplyMedia`).
 *
 * Bot tokens are fetched from the user's aiUserPreferences.messengerKeys (BYOK).
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { internalAction } from "../_generated/server";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import { threadPolicySpace } from "../chat/lib/policy-space";
import { digestCandidates, formatMemoryDigest, MEMORY_DIGEST_SOURCE_CHECKS, MEMORY_OFF_DIGEST } from "../memory/export-format";
import { readBotLabels, readExportMemories } from "../memory/markdown-export";
import { MESSENGER_RUN_SCOPE, MESSENGER_RUN_TTL_MS } from "../lib/claim-once";
import { memoryLogger } from "../lib/logger";
import { runHeadlessAgent } from "../chat/lib/headless-run";
import type { ChatCommand } from "./lib/chat-commands";
import { failureCause } from "./lib/failure-cause";
import { helpText, isPairedDirectChat, statusNotice, statusText, TELEGRAM_MENU_COMMANDS } from "./lib/chat-commands";
import type { Delivery } from "./lib/platform-media";
import { requireKey } from "./lib/platform-media";
import { MEMORY_DIGEST_FAILED_NOTICE } from "./lib/memory-command";
import { AI_DISCLOSURE } from "./lib/pairing";
import type { ReplyToolPlan } from "./lib/reply-tools";
import { chooseReplyModel, MESSENGER_TEXT_REPLY_MAX_STEPS, MESSENGER_TOOL_REPLY_MAX_STEPS, MESSENGER_TOOL_SYSTEM, planReplyTools } from "./lib/reply-tools";
import { ingestAttachments, sendReplyMedia } from "./media";
import { sendDiscordMessage } from "./platforms/discord";
import { sendFeishuMessage } from "./platforms/feishu";
import { sendLineMessage } from "./platforms/line";
import { sendSlackMessage } from "./platforms/slack";
import { sendTeamsMessage } from "./platforms/teams";
import { sendTelegramMessage, setTelegramCommands } from "./platforms/telegram";
import { sendWeChatMessage, WECHAT_SERVICE_WINDOW_MS, WECHAT_TEXT_MAX } from "./platforms/wechat";
import { sendWhatsAppMessage, WHATSAPP_SERVICE_WINDOW_MS } from "./platforms/whatsapp";

export { MESSENGER_MEDIA_MODEL } from "./lib/reply-tools";

/** Sent instead of a model reply when nothing in a media message could be read. */
export const UNREADABLE_MEDIA_NOTICE =
    "I couldn't read what you sent — the file may be too large or of a type I don't support. Please try another file, or send your message as text.";

const vAttachment = v.object({
    kind: v.union(v.literal("audio"), v.literal("file"), v.literal("image"), v.literal("video"), v.literal("voice")),
    messageId: v.optional(v.string()),
    mimeType: v.optional(v.string()),
    name: v.optional(v.string()),
    ref: v.string(),
    size: v.optional(v.number()),
    transcript: v.optional(v.string()),
});

/** Customer-service windows, per platform: a free-form reply after this long is refused. */
const REPLY_WINDOWS_MS: Partial<Record<string, number>> = {
    wechat: WECHAT_SERVICE_WINDOW_MS,
    whatsapp: WHATSAPP_SERVICE_WINDOW_MS,
};

const windowClosedNotice = (platform: string): string => {
    const hours = Math.round((REPLY_WINDOWS_MS[platform] ?? 0) / 3_600_000);
    const name = platform === "wechat" ? "WeChat" : "WhatsApp";

    return `This reply was not delivered: ${name} only allows free-form replies within ${String(hours)} hours of the sender's last message, and that window had closed. It reopens when they write again.`;
};

const isReplyWindowOpen = (delivery: Delivery, now: number = Date.now()): boolean => {
    const window = REPLY_WINDOWS_MS[delivery.platform];

    return window === undefined || delivery.inboundAt === undefined || now - delivery.inboundAt < window;
};

/**
 * Store a media message's attachments and complete its `pending` row. Always
 * completes the row — a failed download must not leave it pending, which would
 * hold back the thread's replies until it went stale. `false` when nothing in
 * it could be read.
 */
const completeMediaMessage = async (
    ctx: ActionCtx,
    options: {
        attachments: Parameters<typeof ingestAttachments>[1]["attachments"];
        caption?: string;
        keys: Record<string, string>;
        messageId: Id<"messages">;
        paused?: boolean;
        platform: string;
        threadId: Id<"threads">;
        userId: string;
    },
): Promise<boolean> => {
    const { messageId, ...ingestOptions } = options;

    try {
        const ingested = await ingestAttachments(ctx, ingestOptions);

        await ctx.runMutation(internal.messenger.functions.completeMessengerMessage, {
            fileIds: ingested.fileIds,
            messageId,
            parts: ingested.parts,
            text: ingested.text,
        });

        return ingested.hasContent;
    } catch (error) {
        await ctx.runMutation(internal.messenger.functions.completeMessengerMessage, { messageId, text: options.caption ?? "" });

        throw error;
    }
};

const vRespondArgs = {
    /** A media message's attachments; its `pending` row is completed here. */
    attachments: v.optional(v.array(vAttachment)),
    /** A media message's caption. */
    caption: v.optional(v.string()),
    inboundAt: v.optional(v.number()),
    /** The row the webhook saved for this message; absent for an unsupported one. */
    messageId: v.optional(v.id("messages")),
    /** Send this text instead of running the agent (e.g. "text only" for a voice note). */
    notice: v.optional(v.string()),
    platform: v.string(), // MessengerPlatform
    platformChatId: v.string(),
    platformThreadTs: v.optional(v.string()), // Slack thread timestamp
    replyToId: v.optional(v.string()), // Teams activity id
    replyToken: v.optional(v.sensitive(v.string())), // LINE reply token
    serviceUrl: v.optional(v.string()), // Teams Bot Connector endpoint
    threadId: v.id("threads"),
    userId: v.string(),
};

export interface RespondArgs extends Delivery {
    attachments?: Parameters<typeof ingestAttachments>[1]["attachments"];
    caption?: string;
    messageId?: Id<"messages">;
    notice?: string;
    threadId: Id<"threads">;
    userId: string;
}

/**
 * The tools this reply may use: the thread's connection setting, charged as
 * one headless round. Refused by the quota — or for an owner who may not run
 * headless work — the reply still goes out, text only.
 */
const resolveReplyTools = async (ctx: ActionCtx, threadId: Id<"threads">, userId: string): Promise<ReplyToolPlan | null> => {
    const plan = planReplyTools(await ctx.runQuery(internal.messenger.functions.getReplyToolSetting, { threadId, userId }));

    if (!plan) {
        return null;
    }

    const charge = await ctx.runMutation(internal.messenger.functions.chargeReplyToolRound, { userId });

    if (charge !== "charged") {
        console.warn(`[Messenger] Reply tools skipped (${charge}); answering text only`);

        return null;
    }

    return plan;
};

/**
 * Run the agent for a reply. Memory is intentionally OFF for messenger
 * responses: the bot owner's stored memories are private to them, but
 * messenger senders are external platform users — leaking the owner's
 * memories to those senders would be a cross-user disclosure, and extracting
 * memories from third-party messages would let them poison the bot owner's
 * memory bank. Personalization (about-me, nickname, profession, custom
 * instructions, location) stays out for the same reason: the reply's reader
 * is not the owner.
 *
 * Tools come from the connection row alone (`lib/reply-tools.ts`), so nothing
 * the sender writes can widen them; the run is headless, so the owner's `ask`
 * tools are dropped, and every tool runs as the owner.
 */
const generateReply = async (
    ctx: ActionCtx,
    threadId: Id<"threads">,
    userId: string,
    shouldStop: () => Promise<boolean>,
): Promise<{ replyTools: ReplyToolPlan | null; text: string }> => {
    const replyTools = await resolveReplyTools(ctx, threadId, userId);
    const media = await ctx.runQuery(internal.messenger.functions.threadRecentMedia, { threadId });
    const tools = replyTools !== null;
    // Only the file or media/tool model can move under the owner's rules (`chooseReplyModel`); the text model is the chat default.
    const rules = media !== "none" || tools ? await loadModelFilterRules(ctx, userId, await threadPolicySpace(ctx, threadId)) : undefined;
    const result = await runHeadlessAgent(ctx, {
        feature: "messenger",
        maxSteps: replyTools ? MESSENGER_TOOL_REPLY_MAX_STEPS : MESSENGER_TEXT_REPLY_MAX_STEPS,
        memory: false,
        model: chooseReplyModel({ media, rules, tools }),
        // A messenger reply has no organization: it runs in the personal space (org-policy.md §6a).
        organizationId: null,
        origin: "messenger",
        personalization: "none",
        shouldStop,
        thread: { threadId },
        ...(replyTools
            ? {
                  system: MESSENGER_TOOL_SYSTEM,
                  toolAllowlist: replyTools.allowlist,
                  toolAllowlistKeepsMcp: replyTools.keepMcpTools,
                  tools: "headless" as const,
              }
            : { tools: "none" as const }),
        userId,
    });

    return { replyTools, text: result.text || "I couldn't generate a response. Please try again." };
};

/**
 * The reply of {@link generateReply}, run under the marker `/stop` finds a running reply by (`MESSENGER_RUN_SCOPE`), which is released when the run
 * ends and lapses by itself if the action dies. `undefined` means the owner stopped it: before the model was called (nothing charged), between its steps,
 * or after it answered, and the reply is not sent. A model call already running is not cancelled, so it is still charged; its text stays in
 * the chat's history. A marker another run holds is not waited for: the reply still runs, and only a `/stop` sent before it started applies.
 */
const generateStoppableReply = async (
    ctx: ActionCtx,
    threadId: Id<"threads">,
    userId: string,
    newestUserMessageId: string | undefined,
): Promise<{ replyTools: ReplyToolPlan | null; text: string } | undefined> => {
    const runClaimedAt = await ctx.runMutation(internal.lib.claim_once.claimKeyFenced, {
        key: threadId,
        scope: MESSENGER_RUN_SCOPE,
        ttlMs: MESSENGER_RUN_TTL_MS,
        userId,
    });
    const stopped = async (): Promise<boolean> =>
        await ctx.runQuery(internal.messenger.functions.stopRequested, { newestUserMessageId, threadId, ...(runClaimedAt !== null && { runClaimedAt }) });

    try {
        if (await stopped()) {
            return undefined;
        }

        const reply = await generateReply(ctx, threadId, userId, stopped);

        return (await stopped()) ? undefined : reply;
    } catch (error) {
        // A run the owner stopped that then throws is not answered with an error message.
        if (await stopped().catch(() => false)) {
            return undefined;
        }

        throw error;
    } finally {
        if (runClaimedAt !== null) {
            // The reply is already made: a release that fails must not turn it into an error reply. The marker lapses by itself.
            try {
                await ctx.runMutation(internal.lib.claim_once.releaseKey, { claimedAt: runClaimedAt, key: threadId, scope: MESSENGER_RUN_SCOPE });
            } catch (error) {
                console.error("[Messenger] Failed to release the run marker; it lapses by itself", error);
            }
        }
    }
};

type SendOutcome = Awaited<ReturnType<typeof sendPlatformMessage>>;

/**
 * Art. 50(1): the chat's first delivered reply says it comes from an AI. The
 * disclosure is recorded only once a reply carrying it was sent, so a refused,
 * failed or crashed send leaves the chat due for the next reply. Two replies
 * racing past the check may both carry it; that repeats a notice, never drops one.
 */
const sendWithAiDisclosure = async (
    ctx: ActionCtx,
    delivery: Delivery,
    messengerKeys: Record<string, string>,
    options: { text: string; threadId: Id<"threads">; userId: string },
): Promise<SendOutcome> => {
    const disclosed = await ctx.runQuery(internal.messenger.functions.aiDisclosureSent, { threadId: options.threadId });
    const outcome = await sendPlatformMessage(delivery, disclosed ? options.text : `${AI_DISCLOSURE}\n\n${options.text}`, messengerKeys);

    if (!disclosed && outcome === "sent") {
        // The reply is delivered already: a failure here must not turn it into an error reply.
        try {
            await ctx.runMutation(internal.messenger.functions.markAiDisclosed, { threadId: options.threadId, userId: options.userId });
        } catch (error) {
            console.error("[Messenger] Failed to record the AI disclosure; the next reply will carry it again", error);
        }
    }

    return outcome;
};

/**
 * Upload the files a tool reply produced. A tool run can outlast the window it
 * started in, so the window is checked again before any upload; the platform
 * adapters still apply their own size limits.
 */
const sendToolReplyMedia = async (
    ctx: ActionCtx,
    options: { delivery: Delivery; keys: Record<string, string>; threadId: Id<"threads">; userId: string },
): Promise<"not_sent" | "sent" | "window_closed"> => {
    const { delivery, keys } = options;

    if (!isReplyWindowOpen(delivery)) {
        return "window_closed";
    }

    return await sendReplyMedia(ctx, { ...options, sendText: async (text) => await sendPlatformMessage(delivery, text, keys) });
};

/** What a sender is told, once, while the assistant is paused. */
const PAUSED_NOTICE = "This assistant is paused and will not reply to this message.";

/**
 * Answer one inbound message: complete its media, then run the agent (with the
 * connection's tools when the owner enabled them) and send the text and any
 * files the reply produced. The body of {@link generateAndSendResponse}.
 */
export const respondToInbound = async (ctx: ActionCtx, args: RespondArgs): Promise<void> => {
    const { attachments, caption, messageId, notice, threadId, userId, ...delivery } = args;
    const { platform } = delivery;

    try {
        // Decrypt the user's messenger bot tokens (BYOK)
        const messengerKeys = await ctx.runQuery(internal.auth.functions.getDecryptedMessengerKeysQuery, {
            userId,
        });

        // A notice (unsupported content) answers this one message, no model run.
        let responseText = notice;
        // Asked before the media is stored: a recording is not transcribed, and so not charged, while paused.
        const paused = await ctx.runQuery(internal.chat.pause_scope.pauseScopeForSend, { threadId, userId });

        const unreadableMedia =
            messageId !== undefined &&
            attachments !== undefined &&
            attachments.length > 0 &&
            !(await completeMediaMessage(ctx, {
                attachments,
                caption,
                keys: messengerKeys,
                messageId,
                paused: paused?.scope !== undefined,
                platform,
                threadId,
                userId,
            }));

        // Paused (the bot, or everything of the owner's): the message and its media are saved, the sender is told once, and
        // nothing is answered later.
        if (paused?.scope !== undefined) {
            if (
                isReplyWindowOpen(delivery) &&
                (await ctx.runMutation(internal.messenger.functions.claimPausedNotice, { since: paused.since ?? 0, threadId, userId }))
            ) {
                await sendPlatformMessage(delivery, PAUSED_NOTICE, messengerKeys);
            }

            return;
        }

        // Outside a customer-service window the platform will refuse the reply,
        // so do not spend the owner's model budget producing one.
        if (!isReplyWindowOpen(delivery)) {
            await ctx.runMutation(internal.messenger.functions.saveMessengerNotice, { text: windowClosedNotice(platform), threadId, userId });

            return;
        }

        let newestUserMessageId: string | undefined;

        if (responseText === undefined) {
            // One reply per burst, none while a media message is still being
            // stored — that message's own action answers once it is in.
            const claim = await ctx.runMutation(internal.messenger.functions.claimThreadReply, { threadId, userId });

            if (!claim.claimed) {
                return;
            }

            newestUserMessageId = claim.newestUserMessageId;

            // Nothing readable, and nothing newer to answer: say so instead of a model run.
            if (unreadableMedia && claim.newestUserMessageId === messageId) {
                responseText = UNREADABLE_MEDIA_NOTICE;
            }
        }

        let replyTools: ReplyToolPlan | null = null;

        if (responseText === undefined) {
            const reply = await generateStoppableReply(ctx, threadId, userId, newestUserMessageId);

            // Stopped by the owner (`/stop`): nothing is sent.
            if (reply === undefined) {
                return;
            }

            ({ replyTools, text: responseText } = reply);
        }

        // Send response back to the platform using per-user BYOK tokens
        let outcome = await sendWithAiDisclosure(ctx, delivery, messengerKeys, { text: responseText, threadId, userId });

        // Only a reply with tools can have produced files.
        if (outcome === "sent" && replyTools) {
            outcome = await sendToolReplyMedia(ctx, { delivery, keys: messengerKeys, threadId, userId });
        }

        if (outcome === "window_closed") {
            await ctx.runMutation(internal.messenger.functions.saveMessengerNotice, { text: windowClosedNotice(platform), threadId, userId });
        }
    } catch (error) {
        console.error(`[Messenger] Failed to generate response for ${platform}:`, error);

        // Try to send an error message to the user
        const errorMessage = "Sorry, I encountered an error processing your message. Please try again.";

        try {
            const messengerKeys = await ctx.runQuery(internal.auth.functions.getDecryptedMessengerKeysQuery, {
                userId,
            });

            await sendWithAiDisclosure(ctx, delivery, messengerKeys, { text: errorMessage, threadId, userId });
        } catch {
            // If we can't even send the error message, just log it
            console.error(`[Messenger] Failed to send error message to ${platform}`);
        }
    }
};

export const generateAndSendResponse = internalAction
    .input(vRespondArgs)
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await respondToInbound(ctx, args);

        return null;
    });

/**
 * Send a fixed text with no thread and no model run — the pairing gate's
 * "paired" / "this bot is private" replies (`messenger/pairing.ts`). Failures are
 * logged and swallowed: a notice is a courtesy, never worth a retry storm.
 */
export const sendNotice = internalAction
    .input({
        inboundAt: v.optional(v.number()),
        platform: v.string(),
        platformChatId: v.string(),
        platformThreadTs: v.optional(v.string()),
        replyToId: v.optional(v.string()),
        replyToken: v.optional(v.sensitive(v.string())),
        serviceUrl: v.optional(v.string()),
        text: v.string(),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args: { text, userId, ...delivery }, ctx }) => {
        await sendFixedText(ctx, delivery, userId, text);

        return null;
    });

/** Send a fixed text while the reply window is open; a failed send is logged and swallowed, as for a notice, and reported as `failed`. */
const sendFixedText = async (
    ctx: Pick<ActionCtx, "runQuery">,
    delivery: Delivery,
    userId: string,
    text: string,
    stillValid?: () => Promise<boolean>,
): Promise<"failed" | "sent" | "skipped"> => {
    if (!isReplyWindowOpen(delivery)) {
        return "skipped";
    }

    try {
        const messengerKeys = await ctx.runQuery(internal.auth.functions.getDecryptedMessengerKeysQuery, { userId });

        // A pairing reset can land while the keys are read, so a command that must not reach a former chat checks again here.
        if (stillValid && !(await stillValid())) {
            return "skipped";
        }

        // A refusal (a rate limit, a 5xx) is returned, not thrown, and counts as a failed send.
        return (await sendPlatformMessage(delivery, text, messengerKeys)) === "not_sent" ? "failed" : "sent";
    } catch (error) {
        console.error(`[Messenger] Failed to send notice on ${delivery.platform}:`, error);

        return "failed";
    }
};

/** Platforms whose one message holds less than the digest's own limit. */
const DIGEST_MAX_CHARS: Partial<Record<string, number>> = { wechat: WECHAT_TEXT_MAX };

/** What `/memory` answers: that memory is off, or the digest of the active memories, cut to the platform's message. */
export const memoryDigestText = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, platform: string): Promise<string> => {
    if (!(await ctx.runQuery(internal.memory.functions.isMemoryEnabled, { userId }))) {
        return MEMORY_OFF_DIGEST;
    }

    const [{ rows, truncated }, timeZone] = await Promise.all([
        readExportMemories(ctx, userId),
        ctx.runQuery(internal.memory.functions.getUserTimeZone, { userId }),
    ]);

    const now = Date.now();
    // The same bot labels as the download, from one call; past the read limit every bot reads "a bot".
    const { labels: bots } = await readBotLabels(ctx, userId, rows);
    // Unlike the download (the signed-in owner, who sees the same rows in settings), a phone may be read by anyone holding
    // it: memories whose source chat is locked, in the trash or gone are left out. One read for the candidates checked.
    const sourceIds = [
        ...new Set(
            digestCandidates(rows, now, timeZone)
                .slice(0, MEMORY_DIGEST_SOURCE_CHECKS)
                .flatMap((row) => (row.sourceThreadId === undefined ? [] : [row.sourceThreadId])),
        ),
    ];
    const hiddenSources = new Set(
        sourceIds.length === 0 ? [] : await ctx.runQuery(internal.memory.markdown_export.readHiddenSourceThreads, { threadIds: sourceIds, userId }),
    );

    return formatMemoryDigest(rows, { bots, hiddenSources, maxChars: DIGEST_MAX_CHARS[platform], now, timeZone, truncated });
};

/** What the webhook queues for a command from the paired contact. */
interface PairedCommandArgs extends Delivery {
    connectionId: Id<"messengerConnections">;
    /** The contact who sent the command, as the webhook saw it. */
    platformUserId: string;
    userId: string;
}

/**
 * The connection while it is still paired to the same owner and contact as when a command was queued, `null` after a
 * pairing reset or a re-pairing (a new code, another contact) in between.
 */
const readPairedConnection = async (ctx: Pick<ActionCtx, "runQuery">, args: Omit<PairedCommandArgs, "platformChatId">) => {
    const connection = await ctx.runQuery(internal.messenger.functions.getConnectionById, { connectionId: args.connectionId });

    return connection !== null &&
        connection.status === "active" &&
        connection.userId === args.userId &&
        connection.platform === args.platform &&
        connection.platformUserId === args.platformUserId
        ? connection
        : null;
};

/** The same, and in the chat it was paired in, which is the only chat `/memory` answers in. */
const stillPairedAs = async (ctx: Pick<ActionCtx, "runQuery">, args: PairedCommandArgs): Promise<boolean> => {
    const connection = await readPairedConnection(ctx, args);

    return connection !== null && connection.platformChatId === args.platformChatId;
};

/**
 * List the commands in the paired Telegram chat's menu. A courtesy after pairing: nothing is set once the pairing changed (checked again
 * after the bot keys are read), and a failure is logged by its name and code and never retried or surfaced.
 */
export const registerCommandMenu = async (ctx: Pick<ActionCtx, "runQuery">, args: PairedCommandArgs): Promise<void> => {
    if (args.platform !== "telegram" || !(await stillPairedAs(ctx, args))) {
        return;
    }

    try {
        const messengerKeys = await ctx.runQuery(internal.auth.functions.getDecryptedMessengerKeysQuery, { userId: args.userId });

        if (!(await stillPairedAs(ctx, args))) {
            return;
        }

        if (!(await setTelegramCommands(requireKey(messengerKeys, "telegram_bot_token", "Telegram bot token"), args.platformChatId, TELEGRAM_MENU_COMMANDS))) {
            console.error("[Messenger] Telegram did not take the command menu");
        }
    } catch (error) {
        console.error("[Messenger] Failed to set the Telegram command menu", failureCause(error));
    }
};

/** Scheduled by pairing for a Telegram connection (`pairing.ts#checkSenderPairing`). */
export const setCommandMenu = internalAction
    .input({
        connectionId: v.id("messengerConnections"),
        platform: v.string(),
        platformChatId: v.string(),
        platformUserId: v.string(),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await registerCommandMenu(ctx, args);

        return null;
    });

/**
 * The `/memory` reply (`lib/memory-command.ts`): the owner's memory digest, that memory is off, or, when the read
 * fails, that it could not be read. Nothing is read or sent once the reply window closed or the pairing changed, and
 * the pairing is checked again just before the send.
 */
export const answerMemoryCommand = async (ctx: Pick<ActionCtx, "runQuery">, args: PairedCommandArgs): Promise<void> => {
    // `args` is the delivery too: the extra ids it carries are not read by the send.
    if (!isReplyWindowOpen(args) || !(await stillPairedAs(ctx, args))) {
        return;
    }

    const text = await memoryDigestText(ctx, args.userId, args.platform).catch((error: unknown) => {
        memoryLogger.error("memory_digest: the owner's memories could not be read for /memory", failureCause(error));

        return MEMORY_DIGEST_FAILED_NOTICE;
    });

    // Building the digest takes several reads: the pairing is read again right before the send, by the same rule.
    await sendFixedText(ctx, args, args.userId, text, async () => await stillPairedAs(ctx, args));
};

/** Scheduled by the webhook only for the paired contact in the paired, one-to-one chat (`answerMemoryCommand`). */
export const sendMemoryDigest = internalAction
    .input({
        connectionId: v.id("messengerConnections"),
        inboundAt: v.optional(v.number()),
        platform: v.string(),
        platformChatId: v.string(),
        platformThreadTs: v.optional(v.string()),
        platformUserId: v.string(),
        replyToId: v.optional(v.string()),
        replyToken: v.optional(v.sensitive(v.string())),
        serviceUrl: v.optional(v.string()),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await answerMemoryCommand(ctx, args);

        return null;
    });

interface ChatCommandArgs extends PairedCommandArgs {
    command: ChatCommand;
    /** What the platform said of the chat the command came from (`InboundMessage`). */
    direct?: boolean;
    directUnknown?: boolean;
    /** The answer to `/new` and `/stop`, which the webhook decided when it ran them there, in arrival order. */
    text?: string;
}

/** What each command answers; `/status` shows the owner's setup, so only in the paired one-to-one chat, and anywhere else it says where it works. */
const COMMAND_TEXT: Record<ChatCommand, (args: ChatCommandArgs, connection: Doc<"messengerConnections">) => string | undefined> = {
    help: (_args, connection) => helpText(connection.platform),
    new: (args) => args.text,
    status: (args, connection) =>
        isPairedDirectChat({ chatId: args.platformChatId, direct: args.direct }, connection.platformChatId)
            ? statusText(connection.replyTools)
            : statusNotice(args, connection.platform),
    stop: (args) => args.text,
};

/**
 * The reply to a chat command (`lib/chat-commands.ts`): fixed text, no thread row and no model run. `/help`
 * goes to the paired contact in any chat; `/status` shows how replies are set up, so only in the paired one-to-one
 * chat, and anywhere else a notice that says where it works. Nothing is sent once the pairing changed, checked after
 * the keys are read, or the reply window closed (`sendFixedText`).
 */
export const answerChatCommand = async (ctx: Pick<ActionCtx, "runQuery">, args: ChatCommandArgs): Promise<void> => {
    const connection = await readPairedConnection(ctx, args);

    if (connection === null) {
        return;
    }

    // The pairing (contact and paired chat) must be what the text was built from when it goes out.
    const stillBuiltFrom = async (): Promise<boolean> => {
        const current = await readPairedConnection(ctx, args);

        return current !== null && current.platformChatId === connection.platformChatId;
    };

    const text = COMMAND_TEXT[args.command](args, connection);

    if (text !== undefined) {
        const sent = await sendFixedText(ctx, args, args.userId, text, stillBuiltFrom);

        // `/new` and `/stop` are already done: a send that failed reaches the scheduler, which tries the job again.
        if (sent === "failed" && (args.command === "new" || args.command === "stop")) {
            throw new Error(`The answer to /${args.command} was not sent`);
        }
    }
};

/** Scheduled by the webhook only for the paired contact (`webhooks.ts#answerChatCommand`). */
export const sendChatCommandReply = internalAction
    .input({
        command: v.union(v.literal("help"), v.literal("new"), v.literal("status"), v.literal("stop")),
        connectionId: v.id("messengerConnections"),
        direct: v.optional(v.boolean()),
        directUnknown: v.optional(v.boolean()),
        inboundAt: v.optional(v.number()),
        platform: v.string(),
        platformChatId: v.string(),
        platformThreadTs: v.optional(v.string()),
        platformUserId: v.string(),
        replyToId: v.optional(v.string()),
        replyToken: v.optional(v.sensitive(v.string())),
        serviceUrl: v.optional(v.string()),
        text: v.optional(v.string()),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await answerChatCommand(ctx, args);

        return null;
    });

/**
 * Route a message to the correct platform's send function.
 * Uses per-user decrypted bot tokens from messengerKeys.
 */
const sendPlatformMessage = async (delivery: Delivery, text: string, messengerKeys: Record<string, string>): Promise<"not_sent" | "sent" | "window_closed"> => {
    const { platform, platformChatId: chatId } = delivery;

    switch (platform) {
        case "discord": {
            const delivered = await sendDiscordMessage(requireKey(messengerKeys, "discord_bot_token", "Discord bot token"), chatId, text);

            // A tool reply with no text still ships its files, so an empty send is not a refusal.
            return delivered || text.trim() === "" ? "sent" : "not_sent";
        }
        case "feishu": {
            await sendFeishuMessage(
                {
                    appId: requireKey(messengerKeys, "feishu_app_id", "Feishu App ID"),
                    appSecret: requireKey(messengerKeys, "feishu_app_secret", "Feishu App Secret"),
                    domain: messengerKeys.feishu_domain,
                },
                chatId,
                text,
            );

            return "sent";
        }
        case "line": {
            await sendLineMessage(requireKey(messengerKeys, "line_channel_access_token", "LINE channel access token"), chatId, text, delivery.replyToken);

            return "sent";
        }
        case "slack": {
            const delivered = await sendSlackMessage(requireKey(messengerKeys, "slack_bot_token", "Slack bot token"), chatId, text, delivery.platformThreadTs);

            return delivered || text.trim() === "" ? "sent" : "not_sent";
        }
        case "teams": {
            if (!delivery.serviceUrl || !delivery.replyToId) {
                throw new Error("Teams reply needs the activity's serviceUrl and id");
            }

            await sendTeamsMessage(
                {
                    appId: requireKey(messengerKeys, "teams_app_id", "Teams App ID"),
                    appPassword: requireKey(messengerKeys, "teams_app_password", "Teams App password"),
                    tenantId: messengerKeys.teams_tenant_id,
                },
                delivery.serviceUrl,
                chatId,
                delivery.replyToId,
                text,
            );

            return "sent";
        }
        case "telegram": {
            // Nothing to say is not a refusal: a tool reply's files still go out. Only a failed send is `not_sent`.
            if (text.trim() === "") {
                return "sent";
            }

            const delivered = await sendTelegramMessage(requireKey(messengerKeys, "telegram_bot_token", "Telegram bot token"), chatId, text);

            return delivered ? "sent" : "not_sent";
        }
        case "wechat": {
            return await sendWeChatMessage(
                {
                    appId: requireKey(messengerKeys, "wechat_app_id", "WeChat AppID"),
                    appSecret: requireKey(messengerKeys, "wechat_app_secret", "WeChat AppSecret"),
                },
                chatId,
                text,
            );
        }
        case "whatsapp": {
            return await sendWhatsAppMessage(
                requireKey(messengerKeys, "whatsapp_access_token", "WhatsApp access token"),
                requireKey(messengerKeys, "whatsapp_phone_number_id", "WhatsApp phone number ID"),
                chatId,
                text,
            );
        }
        default: {
            throw new Error(`Unknown platform: ${platform}`);
        }
    }
};

export default generateAndSendResponse;
