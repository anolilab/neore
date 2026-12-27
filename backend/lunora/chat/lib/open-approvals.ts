/**
 * What the sidebar's "Review" popover may show of one open request (`getOpenApprovals`): the tool, where it comes from and its
 * arguments exactly as the chat's own card shows them, and only for a request the popover may let the person answer. Anything else
 * comes back as "not answerable here" with no name, input or question text: the person opens the chat.
 */
import type { Doc } from "../../_generated/dataModel";
import { ASK_USER_TOOL_NAME } from "../tools/ask-user-constants";
import { REQUEST_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import { APPROVED_IN_THE_CHAT } from "./approved-in-the-chat";
import { signInTargetOf } from "./connector-sign-in-pause";
import { inputHidesText } from "./input-hides-text";
import { isToolApprovalRunExpired } from "./tool-approval-cleanup";
import type { PendingToolRequest } from "./tool-approval-claim";

/** Most open requests one read lists. Past it the read says it was cut short, and the chat holds the rest. */
export const OPEN_APPROVALS_MAX = 10;

/**
 * Longest arguments text (UTF-16 units) shown. A longer one is never cut: a cut text would be an approval of what the person has not
 * seen, so that request is not answerable here.
 */
export const OPEN_APPROVAL_INPUT_MAX = 20_000;

/**
 * Tools whose chat card shows more than their arguments (the memories a `forget` deletes, a follow-up's schedule, the model of a
 * delegation, the pull requests a merge lands): only that card can show what is approved.
 */
const CARD_ONLY_TOOLS: ReadonlySet<string> = new Set([...APPROVED_IN_THE_CHAT, "delegateToSubAgent"]);

export type OpenApproval =
    | { answerable: false; approvalId: string }
    | { answerable: true; approvalId: string; hidesText: boolean; input: string; server: string | null; tool: string };

/** The arguments as the chat's card prints them: a string as it is, anything else as indented JSON. */
const inputText = (input: unknown): string => {
    if (typeof input === "string") {
        return input;
    }

    return input === undefined ? "" : JSON.stringify(input, null, 2);
};

/**
 * One open request, from its place in the latest turn and its approval row. Answerable only when the row is still pending, is this
 * chat's and this person's, belongs to no sub-agent run, is no question, secret card or sign-in, and its chat card shows no more than
 * the arguments; and the whole arguments fit.
 */
export const describeOpenApproval = (
    request: PendingToolRequest,
    row: Doc<"toolApprovalRuns"> | null,
    own: { now: number; threadId: string; userId: string },
): OpenApproval | undefined => {
    if (row === null || row.threadId !== own.threadId || row.userId !== own.userId || row.status !== "pending" || isToolApprovalRunExpired(row, own.now)) {
        // Not an open request of this chat's owner any more: it is not listed at all.
        return undefined;
    }

    const { approvalId } = row;
    const { label, toolName } = request;
    const tool = label?.tool ?? toolName;
    const refused =
        tool === null ||
        toolName === null ||
        row.config.subAgentRunId !== undefined ||
        signInTargetOf(row) !== undefined ||
        (label === null && (toolName === ASK_USER_TOOL_NAME || toolName === REQUEST_SECRET_TOOL_NAME)) ||
        CARD_ONLY_TOOLS.has(toolName);

    if (refused) {
        return { answerable: false, approvalId };
    }

    const input = inputText(request.input);

    return input.length > OPEN_APPROVAL_INPUT_MAX
        ? { answerable: false, approvalId }
        : {
              answerable: true,
              approvalId,
              // Judged on the strings of the arguments, not on the JSON text above, where a carriage return or an escape character is already `\\r` or `\\u001b`.
              hidesText: inputHidesText(request.input, toolName),
              input,
              server: label?.server ?? null,
              tool,
          };
};
