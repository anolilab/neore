/** Starts a run nobody is there for on one of the person's computers: a new chat in a worktree of its own, and its first message. For whatever starts one. */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { readUserRunPlan } from "../auth/lib/plan";
import type { AgentPlace } from "../devices/lib/state";
import { getUserTier } from "../lib/rate-limiter";
import { firstMessageRefusal, promptRefusal, readPrompt } from "./lib/first-message";
import type { TurnOrigin } from "./lib/origin";
import { runNameOf } from "./lib/run-origin";
import { RUN_WAIT_MS } from "./lib/run-place";
import { hostStartError } from "./lib/start";
import { startHostSessionFor } from "./remote";
import { sendToHostFor } from "./send";
import type { RunSource } from "./validators";

/**
 * The chat, its session and its first message, in the caller's transaction. Whatever refuses it is thrown in words for the person, which takes all of it back.
 * `id`: the owner's own row of the run, which the origin names (`lib/run-origin.ts`).
 */
export const startRun = async (
    ctx: MutationCtx,
    run: {
        at: AgentPlace & { deviceId: Id<"devices"> };
        id: string;
        /** What the message says sent it, where the chat is called something else. */
        name?: string;
        organizationId: string | undefined;
        source: RunSource;
        text: string;
        title: string;
        userId: string;
    },
): Promise<{ streamId: Doc<"persistentStreams">["_id"]; threadId: string }> => {
    const { at, id, organizationId, source, title, userId } = run;
    const read = readPrompt(run.text);

    if ("refused" in read) {
        throw promptRefusal(read.refused);
    }

    const origin: TurnOrigin = {
        id,
        kind: "unattended",
        name: runNameOf(run.name ?? title),
        run: { at: { agentKey: at.agentKey, folderId: at.folderId }, leaveBy: ctx.now + RUN_WAIT_MS },
        source,
    };
    const { started, threadId } = await startHostSessionFor(ctx, userId, {
        agentKey: at.agentKey,
        clientId: `run:${id}`,
        deviceId: at.deviceId,
        folderId: at.folderId,
        onlyInWorktree: true,
        organizationId,
        origin: { ...origin, startsChat: true },
        title,
    });

    if (!started || threadId === undefined) {
        throw hostStartError("busy", "That start is already being made.");
    }

    const { plan } = await readUserRunPlan(ctx, userId);
    const sent = await sendToHostFor(ctx, {
        organizationId,
        origin,
        plan: getUserTier({ plan }) === "premium" ? "premium" : "free",
        requestId: ctx.newId(),
        text: read.text,
        threadId,
        userId,
    });

    if (sent.outcome !== "sent") {
        throw firstMessageRefusal(sent.outcome);
    }

    return { streamId: sent.streamId as Doc<"persistentStreams">["_id"], threadId };
};
