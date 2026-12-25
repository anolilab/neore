/**
 * `keepChatAfterMerge`: the agent keeps its chat from being archived when its pull request merges, or takes that back. In which
 * chat, and whether the owner has already decided, is judged by the write (`source-control/merge-keep.ts`).
 */
import z from "zod/v4";

import { internal } from "../../_generated/internal";
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { isOwnersOwnTurn } from "../lib/person-tools";
import toonEncodeOutput from "./toon-encode";

type KeepStatus = "not_allowed" | "owner_decided" | "saved";

const MESSAGES: Partial<Record<KeepStatus, string>> = {
    not_allowed: "Only an unlocked, lasting chat of the person's own that nobody else reads or writes to can be kept open this way.",
    owner_decided: "The person has already chosen this for the chat, so it stays as they set it. They can change it in the chat's context panel.",
};

export const keepChatAfterMergeTool = createTool<{ keep: boolean }, { message?: string; status: KeepStatus }, ToolContext>({
    description:
        "The person archives chats when their pull request merges. Call this with keep: true when work the person asked for is left to do " +
        "in this chat after the merge (a follow-up, a rollout, another pull request), so the merge does not archive it. Call it with " +
        "keep: false once nothing is left. The person sees the mark and can change it. It has no effect on archiving for inactivity.",
    execute: async (context, { keep }) => {
        const { threadId, userId } = context;
        const { status } =
            userId && threadId && isOwnersOwnTurn(context)
                ? await context.runMutation(internal.source_control.merge_keep.keepAfterMerge, { keep, threadId, userId })
                : { status: "not_allowed" as const };
        const message = MESSAGES[status];

        return { status, ...(message !== undefined && { message }) };
    },
    inputSchema: z.object({ keep: z.boolean().meta({ description: "true to keep the chat open after the merge, false to take that back" }) }).strict(),
    title: "Keep Chat After Merge",
    toModelOutput: (_context, { output }) => toonEncodeOutput(output),
});
