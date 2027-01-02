import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { agentSwitchOf } from "../../agent/agent-switch-logic";
import { type ByteMeter, pathPageBefore } from "../../agent/branch-rows";
import { getMaxMessage } from "../../agent/messages";
import { holdsOnlyOwnersWords } from "../../agent/others-words";
import { isStrangersPrompt, messageCarriesAppWrittenText } from "../../chat/lib/attached-text";
import { isUnreceivedOriginPrompt } from "./unreceived-prompt";

/** Chats looked through, one made from the other. */
const MAX_SOURCES = 5;
const PAGE_ROWS = 100;
/** Over all of them, as the bytes are. */
const MAX_PAGES = 20;
/** Rows weigh up to 2 MB, and the same mutation reads more than these. */
const MAX_BYTES = 4 * 1024 * 1024;

/** A prompt nobody typed: a stranger's, or one the app wrote, such as a task's or a webhook's, which an API key can have made. */
const isUntyped = (message: Parameters<typeof isStrangersPrompt>[0]): boolean => isStrangersPrompt(message) || messageCarriesAppWrittenText(message);

/**
 * Whether a chat that this one was moved or branched from held a prompt nobody typed when it was. The divider of a move says so itself
 * (`AgentSwitchPart.originPrompted`), but not one from before cloud chats counted, nor of a prompt that an edit replaced or that is too far up to be handed over.
 * So every version of the chat counts, and one that is gone (an API key can delete a chat) or too long to read through counts as holding one, as does one whose link
 * was taken back when an agent did not fork (`fork-fallback.ts#dropBranchLinks`) and an imported one, whose file names no key: it only holds "Continue", until the person writes something.
 */
export const comesFromUntypedChat = async (ctx: QueryCtx, threadId: Id<"threads">): Promise<boolean> => {
    const meter: ByteMeter = { limit: MAX_BYTES, used: 0 };
    let current = threadId;
    let pages = 0;

    for (let step = 0; step < MAX_SOURCES; step += 1) {
        const link = await ctx.db.threadRelationships.findFirst({ where: { threadId: current } });

        if (link === null) {
            const first = await ctx.db.messages.findFirst({ orderBy: [{ order: "asc" }, { stepOrder: "asc" }], where: { threadId: current } });

            if (first?.copiedFromMessageId !== undefined) {
                return true;
            }

            const top = await ctx.db.get("threads", current);

            return top?.createdBy?.startsWith("import:") === true;
        }

        if (link.branchType === "subagent") {
            return false;
        }

        const source = await ctx.db.get("threads", link.parentThreadId);

        if (source !== null && holdsOnlyOwnersWords(source)) {
            return false;
        }

        if (source === null || source.deletingAt !== undefined) {
            return true;
        }

        let from = await getMaxMessage(ctx, source._id);

        while (from) {
            if (pages >= MAX_PAGES || meter.used >= meter.limit) {
                return true;
            }

            pages += 1;

            const { next, rows } = await pathPageBefore(ctx, source._id, from, { limit: PAGE_ROWS, meter });

            if (
                rows.some(
                    (row) =>
                        row._creationTime <= link.createdAt &&
                        !isUnreceivedOriginPrompt(row) &&
                        (isUntyped(row.message as Parameters<typeof isUntyped>[0]) || agentSwitchOf(row)?.originPrompted === true),
                )
            ) {
                return true;
            }

            from = next;
        }

        current = source._id;
    }

    return true;
};
