/**
 * `/help` and `/status`: the paired owner steers a messenger chat with a fixed word, answered by
 * `respond.ts#answerChatCommand` with no thread row and no model run.
 * The sender is already verified by pairing (`messenger/pairing.ts`), so a command is only ever seen from the owner.
 */

import type { MessengerPlatform } from "../schema";
import type { MessengerReplyToolGroup, StoredReplyTools } from "./reply-tools";
import { activeReplyToolGroups } from "./reply-tools";
import { withoutLeadingMention } from "./types";

export type ChatCommand = "help" | "status";

/**
 * `/help` or Telegram's `/help@my_bot` (group 1), or the bare `help` (group 2): the whole message. Arguments are not
 * ignored: `/help me` is not a command. The `@bot` suffix belongs to the slash form only.
 */
const CHAT_COMMAND = /^\s*(?:\/(help|status)(?:@\S+)?|(help|status))\s*$/iu;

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
    "/help: this list\n/status: how this chat replies (in your direct chat with this bot)\n/memory: what this bot remembers about you (in your direct chat with this bot)";

/** Slack and Teams swallow a typed slash for their own commands, so their users are told the bare word works. */
const slashIsSwallowed = (platform: MessengerPlatform): boolean => platform === "slack" || platform === "teams";

const HELP_SLASH_OPTIONAL_NOTE = "\nHere the slash is optional: send `help` or `status` on its own.";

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
