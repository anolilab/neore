/**
 * `/help`, `/status`, `/new` and `/stop`: the paired owner steers a messenger chat with a fixed word, answered by
 * `respond.ts#answerChatCommand` with no thread row and no model run.
 * The sender is already verified by pairing (`messenger/pairing.ts`), so a command is only ever seen from the owner.
 */

import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { MessengerPlatform } from "../schema";
import type { MessengerReplyToolGroup, StoredReplyTools } from "./reply-tools";
import { activeReplyToolGroups } from "./reply-tools";
import { withoutLeadingMention } from "./types";

export type ChatCommand = "help" | "new" | "status" | "stop";

/**
 * `/help` or Telegram's `/help@my_bot` (group 1), or the bare `help` (group 2): the whole message. Arguments are not
 * ignored: `/help me` is not a command. The `@bot` suffix belongs to the slash form only.
 */
const CHAT_COMMAND = /^\s*(?:\/(help|new|status|stop)(?:@\S+)?|(help|new|status|stop))\s*$/iu;

/**
 * Where the leading slash is optional. Slack and Teams keep a leading slash for their own commands, and a Discord
 * application command reaches us as its bare name (`platforms/discord.ts`). Elsewhere a bare "status" is just a word.
 */
const SLASH_OPTIONAL: ReadonlySet<MessengerPlatform> = new Set(["discord", "slack", "teams"]);

/** The command a message is, or `undefined` for anything else, an unknown `/word` included: that goes to the model. */
export const parseChatCommand = (text: string | undefined, platform: MessengerPlatform): ChatCommand | undefined => {
    const match = text === undefined ? null : CHAT_COMMAND.exec(withoutLeadingMention(text));
    const word = match?.[1] ?? (SLASH_OPTIONAL.has(platform) ? match?.[2] : undefined);

    return word === undefined ? undefined : (word.toLowerCase() as ChatCommand);
};

/** The paired chat, when the platform says it is one-to-one: the only chat that may show what is private to the owner. */
export const isPairedDirectChat = (chat: { chatId: string; direct?: boolean }, pairedChatId: string | undefined): boolean =>
    chat.direct === true && chat.chatId === pairedChatId;

const HELP_TEXT =
    "/help: this list\n/new: start a new conversation; the history stays, the AI starts fresh\n/stop: stop the reply being written; it is not sent, and what it used is still charged\n/status: how this chat replies (in your direct chat with this bot)\n/memory: what this bot remembers about you (in your direct chat with this bot)";

/** Slack and Teams swallow a typed slash for their own commands, so their users are told the bare word works. */
const slashIsSwallowed = (platform: MessengerPlatform): boolean => platform === "slack" || platform === "teams";

const HELP_SLASH_OPTIONAL_NOTE = "\nHere the slash is optional: send `help`, `new`, `stop` or `status` on its own.";

export const helpText = (platform: MessengerPlatform): string => (slashIsSwallowed(platform) ? `${HELP_TEXT}${HELP_SLASH_OPTIONAL_NOTE}` : HELP_TEXT);

/**
 * What `/status` answers outside the paired one-to-one chat. A Discord message that names no chat type cannot be told
 * from a group DM; a direct chat other than the paired one is told where the bot was paired, not to go to a direct chat.
 */
export const statusNotice = (chat: { direct?: boolean; directUnknown?: boolean }, platform: MessengerPlatform): string => {
    if (chat.directUnknown === true) {
        return "On Discord, /status isn't available in messages yet.";
    }

    if (chat.direct === true) {
        return "This bot was paired in a different chat, so how it replies is not shown here.";
    }

    return `Send ${slashIsSwallowed(platform) ? "status" : "/status"} in your direct chat with this bot: how it replies to you is not shown here.`;
};

/** What `/new` did to a chat (`functions.ts#resetMessengerChat`). `silent` is a chat nobody may reset from a messenger, which is never answered. */
export const vMessengerResetOutcome = v.union(
    v.literal("busy"),
    v.literal("nothing"),
    v.literal("overtaken"),
    v.literal("repeat"),
    v.literal("reset"),
    v.literal("silent"),
    v.literal("summarising"),
    v.literal("unavailable"),
);

export type MessengerResetOutcome = Infer<typeof vMessengerResetOutcome>;

export const NEW_COMMAND_FAILED_NOTICE = "Couldn't do that right now. Please try again in a moment.";

/** The fixed reply to each `/new` outcome that does not depend on the platform; `undefined` for a repeated delivery (answered already) and a chat that is not answered. */
const NEW_COMMAND_REPLIES: Record<Exclude<MessengerResetOutcome | "failed", "nothing">, string | undefined> = {
    busy: "/new works once the last message has been answered. Wait for the reply, or send a message and try again.",
    failed: NEW_COMMAND_FAILED_NOTICE,
    overtaken: "A message arrived after /new, so it did not apply. Send /new again to start fresh from there.",
    repeat: undefined,
    reset: "Started a new conversation.",
    silent: undefined,
    summarising: "Your chat is being condensed. Try /new again in a moment.",
    unavailable: "/new is not available in this chat.",
};

/** The reply to `/new`. `"failed"` is a reset that threw, which the owner is told about without its cause. */
export const newCommandReply = (outcome: MessengerResetOutcome | "failed", platform: MessengerPlatform): string | undefined => {
    if (outcome !== "nothing") {
        return NEW_COMMAND_REPLIES[outcome];
    }

    // On Slack every thread is its own conversation (`externalThreadId` carries the thread's timestamp), and a top-level message is a new one.
    return platform === "slack"
        ? "Nothing to clear here. On Slack each thread is its own conversation: send new inside a thread to restart it."
        : "Nothing to clear.";
};

/** What `/stop` did (`functions.ts#stopMessengerChat`). `silent` is a chat nobody may touch from a messenger, which is never answered. */
export const vMessengerStopOutcome = v.union(v.literal("nothing"), v.literal("silent"), v.literal("stopped"), v.literal("stopping"));

export type MessengerStopOutcome = Infer<typeof vMessengerStopOutcome>;

/** The reply to `/stop`. `stopped` says what a stop cannot undo: the model call already running was charged, and its text stays in the chat's history. */
const STOP_COMMAND_REPLIES: Record<Exclude<MessengerStopOutcome | "failed", "silent">, string> = {
    failed: NEW_COMMAND_FAILED_NOTICE,
    nothing: "Nothing is running.",
    stopped: "Stopped. The reply in progress is not sent; what it used is still charged.",
    stopping: "Already stopping.",
};

export const stopCommandReply = (outcome: MessengerStopOutcome | "failed"): string | undefined =>
    outcome === "silent" ? undefined : STOP_COMMAND_REPLIES[outcome];

/** The commands Telegram's menu lists in the paired chat (`respond.ts#registerCommandMenu`): names are Telegram's (lowercase, no slash), descriptions at most 256 characters. */
export const TELEGRAM_MENU_COMMANDS: ReadonlyArray<{ command: string; description: string }> = [
    { command: "help", description: "List the commands" },
    { command: "new", description: "Start a new conversation" },
    { command: "stop", description: "Stop the reply being written" },
    { command: "status", description: "Show how replies are set up" },
    { command: "memory", description: "Show what the bot remembers about you" },
];

const TOOL_GROUP_LABELS: Record<MessengerReplyToolGroup, string> = {
    codeExecution: "code",
    connectors: "connectors",
    dateTime: "date and time",
    knowledge: "knowledge",
    urlFetch: "reading links",
    webSearch: "web search",
};

/**
 * What `/status` answers, from the connection row alone: whether replies may use tools, and which groups. The model is
 * named by class, not by id: the one a reply runs on depends on the chat's recent media and the owner's model rules.
 */
export const statusText = (setting: StoredReplyTools | null | undefined): string => {
    const groups = activeReplyToolGroups(setting);

    return [
        groups.length > 0 ? `Tools: on (${groups.map((group) => TOOL_GROUP_LABELS[group]).join(", ")})` : "Tools: off",
        groups.length > 0
            ? "Model: one that can use tools, and one that reads images or files when the chat holds them."
            : "Model: the default chat model, or one that reads images or files when the chat holds one.",
        "Your saved memories and profile details are not used in replies here.",
    ].join("\n");
};
