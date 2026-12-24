/**
 * Whether a divider may be written at the end of a chat now: an agent switch (`chat/agent-switch.ts`, `acp/switch.ts`) and a
 * context reset (`lib/clear-context-row.ts`) both ask. Its own module, with no action or model imports, so the send's save
 * can reach the reset without an import cycle.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { hasLiveDeltaStream, hasStreamFor, hasUnsettledStop, isThreadStreaming } from "../../agent/thread-streaming";
import { systemDb } from "../../lib/rls/scope";
import { findPendingApprovalOnLatestTurn } from "./tool-approval-claim";

/** Why a switch was refused, for the client to word: the `data.code` of the error. */
export const AGENT_SWITCH_STREAMING = "AGENT_SWITCH_STREAMING";

/** Approval requests checked for being open on the latest turn — the newest few, never the thread's history. */
const RECENT_APPROVALS_CHECKED = 5;

/**
 * Whether the latest turn waits on a tool approval or a question (`toolApprovalRuns`). Answering it resumes the
 * paused reply on its stored model and hangs the continuation under that reply, past a divider written in between.
 * Read past RLS: the run is stored under the thread's owner, so a collaborator with a write grant would see none.
 * A decision only — no row leaves this function.
 */
const hasOpenApproval = async (ctx: QueryCtx, threadId: Id<"threads">): Promise<boolean> => {
    const runs = await systemDb(ctx)
        .query("toolApprovalRuns")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .order("desc")
        .take(RECENT_APPROVALS_CHECKED);

    for (const run of runs) {
        // A request the conversation moved past is stale and blocks nothing.
        if (run.status === "pending" && (await findPendingApprovalOnLatestTurn(ctx, threadId, run.approvalId))) {
            return true;
        }
    }

    return false;
};

/** A hard rule, so a transcript never has two agents writing at once: refuses while a reply streams or a request waits for an answer. */
export const assertNotStreaming = async (ctx: QueryCtx, thread: Doc<"threads">): Promise<void> => {
    if ((await isThreadStreaming(ctx, thread._id)) || (await hasLiveDeltaStream(ctx, thread._id)) || (await hasUnsettledStop(ctx, thread._id, Date.now()))) {
        throw new LunoraError("CONFLICT", "Wait for the reply to finish, or stop it, before switching", { data: { code: AGENT_SWITCH_STREAMING } });
    }

    if (await hasOpenApproval(ctx, thread._id)) {
        throw new LunoraError("CONFLICT", "Answer the pending request before switching", { data: { code: AGENT_SWITCH_STREAMING } });
    }
};

/** Refuses a switch while the path ends on a prompt whose reply has not started. */
export const assertReplyStarted = async (ctx: QueryCtx, thread: Doc<"threads">, leaf: Doc<"messages">): Promise<void> => {
    // The prompt is saved before its stream exists: a divider written in that gap would sit under a prompt the
    // reply then hangs off, past the divider. A prompt whose run already started, and was stopped or failed
    // before a reply, is no gap, or the user could never leave the model that is not answering. A regenerate's
    // gap, between pointing the leaf at its prompt and creating the stream, is milliseconds and stays open.
    if ((leaf.message as { role?: string } | undefined)?.role === "user" && !(await hasStreamFor(ctx, thread._id, leaf._id))) {
        throw new LunoraError("CONFLICT", "Wait for the reply to start before switching", { data: { code: AGENT_SWITCH_STREAMING } });
    }
};
