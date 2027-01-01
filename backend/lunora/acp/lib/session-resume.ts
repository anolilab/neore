import { LunoraError } from "lunorash/server";

import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { AGENT_SWITCH_UNSUPPORTED } from "../../chat/agent-switch";
import { HostStartRefused, switchForResume } from "../switch";
import type { StoppedBy } from "../validators";
import type { TurnOrigin } from "./origin";
import { sessionOfThread } from "./sessions";
import { WORKTREE_UNAVAILABLE_CODE } from "./worktree";

type Device = Doc<"devices">;
type Offer = NonNullable<Device["acpOffers"]>[number];

/** What a send answers when the computer refuses the start of the session it reopens: one that is outdated or offline is said to be so. */
export const START_REFUSALS = {
    busy: "busy",
    // A start names no context, so this cannot come back; an agent that cannot be reopened is an ended session.
    context_unsupported: "session_ended",
    ineligible: "session_ended",
    input_too_large: "session_ended",
    offline: "offline",
    outdated: "outdated",
} as const;

/** The refusals the switch makes before it writes anything, by their code, as a send answers them. */
const SWITCH_REFUSALS: Readonly<Record<string, "outdated" | "session_ended">> = {
    // The conversation holds what someone else wrote, so it cannot be handed to a computer: the chat cannot go on.
    [AGENT_SWITCH_UNSUPPORTED]: "session_ended",
    // A computer whose app was downgraded below the worktree protocol, for a thread that has had a worktree.
    [WORKTREE_UNAVAILABLE_CODE]: "outdated",
};

/**
 * The chat of a session that opened and was then stopped without a person's wish (`acpSessions.stoppedBy`) goes on in a new session
 * (`session-reopen.ts` has made the guards, and none of them wrote anything). It is the switch to the same agent, so it shares the switch's code
 * (`switch.ts#switchForResume`): the saved session of the agent is loaded when `nativePlanFor` allows it, else the conversation is handed over;
 * the taint, the work checkpoint and the thread's worktree go as they do for a switch.
 *
 * `awaitingLoad`: the new session was asked to load the agent's saved one and has not said whether it did. A prompt taken before that answer would be saved
 * ahead of the handoff a failed load needs (`pendingHandoffOf` stops at the first prompt), so the send is answered `session_starting` and the person's message
 * waits in the client's queue, as it does while any session opens.
 *
 * A refused start leaves the chat as it was, so the next message tries again. Any other error is a bug: it is thrown, and rolls the transaction back.
 */
export const resumeStoppedSession = async (
    ctx: MutationCtx,
    args: {
        device: Device;
        leaf: Doc<"messages">;
        offer: Offer;
        origin: TurnOrigin | undefined;
        session: Doc<"acpSessions">;
        stoppedBy: StoppedBy;
        thread: Doc<"threads">;
    },
    now: number,
): Promise<{ awaitingLoad: boolean; session: Doc<"acpSessions"> | null } | { outcome: "busy" | "offline" | "outdated" | "session_ended" }> => {
    try {
        const { native } = await switchForResume(ctx, { ...args, now });

        return { awaitingLoad: native, session: await sessionOfThread(ctx, args.thread._id) };
    } catch (error) {
        if (error instanceof HostStartRefused) {
            return { outcome: START_REFUSALS[error.refusal] };
        }

        const code = error instanceof LunoraError ? (error.data as { code?: string } | undefined)?.code : undefined;
        const outcome = code === undefined ? undefined : SWITCH_REFUSALS[code];

        if (outcome === undefined) {
            throw error;
        }

        return { outcome };
    }
};
