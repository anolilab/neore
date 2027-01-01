import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { agentSwitchOf } from "../../agent/agent-switch-logic";
import { type ByteMeter, pathPageBefore } from "../../agent/branch-rows";
import { getMaxMessage } from "../../agent/messages";
import { holdsOnlyOwnersWords } from "../../agent/others-words";
import { isStrangersPrompt } from "../../chat/lib/attached-text";
import { isUnreceivedOriginPrompt } from "./unreceived-prompt";

/** Chats looked through, one made from the other. */
const MAX_SOURCES = 5;
const PAGE_ROWS = 100;
/** Over all of them. Rows weigh up to 2 MB, and the same mutation reads more than these. */
const MAX_BYTES = 4 * 1024 * 1024;

/**
 * Whether a chat that this one was moved or branched from held a stranger's prompt when it was ({@link isStrangersPrompt}). The divider of a move says so
 * itself (`AgentSwitchPart.originPrompted`), but not one from before cloud chats counted, nor of a prompt that an edit replaced or that is too far up to be handed over.
 * So every version of the chat counts, and what is too long to read through counts as holding one: it only holds "Continue", until the person writes something.
 */
export const comesFromStrangersChat = async (ctx: QueryCtx, threadId: Id<"threads">): Promise<boolean> => {
    const meter: ByteMeter = { limit: MAX_BYTES, used: 0 };
    let current = threadId;

    for (let step = 0; step < MAX_SOURCES; step += 1) {
        const link = await ctx.db.threadRelationships.findFirst({ where: { threadId: current } });
        const source = link === null || link.branchType === "subagent" ? null : await ctx.db.get("threads", link.parentThreadId);

        if (link === null || source === null || holdsOnlyOwnersWords(source)) {
            return false;
        }

        let from = await getMaxMessage(ctx, source._id);

        while (from) {
            if (meter.used >= meter.limit) {
                return true;
            }

            const { next, rows } = await pathPageBefore(ctx, source._id, from, { limit: PAGE_ROWS, meter });

            if (
                rows.some(
                    (row) =>
                        row._creationTime <= link.createdAt &&
                        !isUnreceivedOriginPrompt(row) &&
                        (isStrangersPrompt(row.message as Parameters<typeof isStrangersPrompt>[0]) || agentSwitchOf(row)?.originPrompted === true),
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
