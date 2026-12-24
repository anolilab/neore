/**
 * `linkIssue`: the agent links its chat to the issue it works on, so the owner later finds the chat by that issue. What may be
 * linked, and in which chat, is decided by the write (`source-control/issue-agent.ts`).
 */
import z from "zod/v4";

import { internal } from "../../_generated/internal";
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { MAX_LENGTH } from "../../lib/validators";
import toonEncodeOutput from "./toon-encode";

const MESSAGES: Record<string, string> = {
    full: "This chat already has as many issue links as it can hold. The person can remove one in the chat's context panel.",
    not_allowed: "An issue can be linked only in an unlocked, lasting chat of the person's own that nobody else reads or writes to.",
    not_an_issue: "That is not a link to an issue. Give the issue's full https link.",
    unsupported_host:
        "Only issues on github.com, gitlab.com, linear.app and *.atlassian.net can be linked here. The person can link this one by pasting the link into the chat.",
};

export const linkIssueTool = createTool<{ url: string }, object, ToolContext>({
    description: `Link this chat to an issue, so the person can find the chat by it later. Use it when this chat is working on that issue and it is not linked yet; not for an issue that is only mentioned, and not again for one the person took off the chat. One issue per call.`,
    execute: async (context, { url }) => {
        const { runTurn, startedBy, threadId, userId } = context;

        // A turn someone other than the owner started, an admin acting as them included, never writes to the owner's chat.
        if (!userId || !threadId || runTurn?.impersonated === true || (startedBy !== undefined && startedBy !== userId)) {
            return { message: MESSAGES.not_allowed, status: "not_allowed" };
        }

        const result = await context.runMutation(internal.source_control.issue_agent.linkIssue, { threadId, url, userId });
        const message = MESSAGES[result.status];

        return { ...result, ...(message !== undefined && { message }) };
    },
    inputSchema: z.object({ url: z.string().min(1).max(MAX_LENGTH.url).meta({ description: "The issue's full link" }) }).strict(),
    title: "Link Issue",
    toModelOutput: (_context, { output }) => toonEncodeOutput(output),
});
