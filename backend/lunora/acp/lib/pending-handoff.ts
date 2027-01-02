import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { agentSwitchOf } from "../../agent/agent-switch-logic";
import { isContextResetRow } from "../../agent/context-reset-shape";
import { walkPath } from "../../agent/branch-rows";
import type { AgentSwitchPart } from "../../agent/agent-switch-validators";
import { STOPPED_NOTICES } from "./stopped-notice";
import { isUnreceivedOriginPrompt } from "./unreceived-prompt";

/**
 * The most a handoff to a coding agent may weigh, in UTF-8 bytes as the signed call carries it. The call's whole input
 * is capped at 32 KiB (`MAX_DEVICE_INPUT_BYTES`) and holds the user's prompt as well, so the handoff takes about a third.
 */
export const HOST_HANDOFF_MAX_BYTES = 12 * 1024;

/** Rows looked at: a divider is followed by the prompt it waits for, so past a turn's few rows there is nothing to find. */
const SCAN_ROWS = 20;

/**
 * Prompts of a session that never opened, looked past without using up {@link SCAN_ROWS}: each try of a chat whose agent keeps failing to start saves one,
 * and they all sit between the divider and the tip. The read stays bounded: at most this many are skipped, and a thread with more reads as delivered.
 */
const MAX_UNOPENED_PROMPTS = 100;

/** How many of a thread's newest sessions are read to tell which of them a prompt was saved in. */
const SESSIONS_READ = 20;

/**
 * What the first prompt after a divider carries: the note of why the session was started again, then the conversation the agent lacks. A `native` divider
 * stores the handoff for a reattach that fails; until then the agent has its own session, and lacks only what happened while it was away (`catchUp`).
 */
const owedBy = ({ catchUp, handoff, mode, stoppedBy }: AgentSwitchPart): OwedHandoff | undefined => {
    const turns = mode === "native" ? catchUp : handoff;
    const text = [stoppedBy && STOPPED_NOTICES[stoppedBy], turns].filter(Boolean).join("\n\n");

    return text === "" ? undefined : { hasTurns: Boolean(turns), text };
};

export interface OwedHandoff {
    /** Turns of the conversation are in it, not only the note of why the session was started again. */
    hasTurns: boolean;
    text: string;
}

/**
 * The handoff a coding agent has not been sent yet: the newest divider on the thread's path that carries one, when no
 * prompt of the user's follows it. The first prompt after a switch carries it (`/hosts/send`), and it is the prompt
 * row that ends the wait, so a later prompt sends none. The exception is a prompt that carried it and was withdrawn
 * (Stop, or the reaper, before the computer acknowledged it): the agent never saw the handoff, so the wait goes on. So does a prompt saved in a
 * session whose agent never opened (it ended `openFailed`): it reached nobody, and it is judged by the session it was saved in, not by its stream row.
 *
 * Derived from the path rather than flagged on the session, so a switch back to a branch that had its handoff sent
 * does not send it again. A prompt typed into the computer's own window is a prompt too, and the thread does not wait for a
 * handoff any more: the computer asks first (`fork-hold.ts` answers it as `pendingHandoff`) and puts it in front of that prompt,
 * and the post that starts its turn says so (`carriesHandoff`, `ingest.ts`).
 */
export const owedHandoffOf = async (ctx: QueryCtx, thread: Doc<"threads">): Promise<OwedHandoff | undefined> => {
    const leaf = await leafRowOf(ctx, thread);

    if (!leaf) {
        return undefined;
    }

    const { page: sessions } = await ctx.db.acpSessions.findMany({
        limit: SESSIONS_READ,
        orderBy: [{ _creationTime: "desc" }],
        where: { threadId: thread._id },
    });
    const session = sessions[0] ?? null;
    let counted = 0;
    // Rows since the last prompt that was met: the reply of the one above them, which counts for nothing where that prompt does.
    let replies = 0;
    let skipped = 0;
    let from: Doc<"messages"> | null = leaf;

    while (from && counted < SCAN_ROWS && skipped < MAX_UNOPENED_PROMPTS) {
        const walked = await walkPath(ctx, thread._id, from, { limit: SCAN_ROWS });

        for (const row of walked.rows) {
            const isPrompt = (row.message as { role?: string } | undefined)?.role === "user";

            // A prompt saved in a session that never opened (it ended `openFailed`, so no turn of it was ever taken) reached no agent, with or without
            // the stream row that would say so: the handoff it was to carry is still owed, and the try uses up none of the rows read.
            // Nor does one of an API key's that no agent took: whoever holds a key could end the wait with prompts that are all refused.
            if (isPrompt && (isUnreceivedOriginPrompt(row) || wasSavedInUnopenedSession(row, sessions))) {
                skipped += 1;
                counted -= replies;
                replies = 0;

                continue;
            }

            counted += 1;
            replies = isPrompt ? 0 : replies + 1;

            // A context reset (`/clear`) starts the conversation the agent is sent: nothing above it is owed to a new session.
            if (isContextResetRow(row)) {
                return undefined;
            }

            const part = agentSwitchOf(row);

            const owed = part && owedBy(part);

            // Past a `native` divider no earlier divider's handoff is for the agent, whether or not it is owed anything.
            if (owed !== undefined || part?.mode === "native") {
                return owed;
            }

            if (isPrompt && !(await carriedUnreceivedHandoff(ctx, row, session))) {
                return undefined;
            }

            if (counted >= SCAN_ROWS) {
                return undefined;
            }
        }

        from = walked.next;
    }

    return undefined;
};

/** Whether the session a prompt was saved in (the newest of those read that was made at or before it) ended without its agent ever opening. */
const wasSavedInUnopenedSession = (row: Doc<"messages">, sessions: ReadonlyArray<Doc<"acpSessions">>): boolean => {
    const saved = sessions.find((session) => session._creationTime <= row._creationTime);

    return saved?.openFailed === true && saved.handoffSentAt === undefined;
};

/**
 * A prompt of the app that carried a handoff and whose turn is over without the agent ever opening it (`handoffSentAt` is
 * set by that `turn_start`): it was withdrawn. A turn still in flight has the handoff on its way, so the wait is over.
 */
const carriedUnreceivedHandoff = async (ctx: QueryCtx, row: Doc<"messages">, session: Doc<"acpSessions"> | null): Promise<boolean> => {
    if (!session || session.handoffSentAt !== undefined) {
        return false;
    }

    const stream = await ctx.db.persistentStreams.findFirst({ where: { messageId: row._id, threadId: row.threadId } });

    return stream?.carriesHandoff === true && stream.hostState === "ended";
};

/** The text of {@link owedHandoffOf}. */
export const pendingHandoffOf = async (ctx: QueryCtx, thread: Doc<"threads">): Promise<string | undefined> => {
    const owed = await owedHandoffOf(ctx, thread);

    return owed?.text;
};

/**
 * Whether the thread is waiting for a coding agent to say if it loaded the saved session the newest divider asked for.
 * Until it does, nobody knows whether the first prompt must carry the handoff, and a prompt sent now would be saved
 * (ending the wait for one) before the answer: so none is taken (`/hosts/send`).
 */
export const awaitingReattach = async (ctx: QueryCtx, thread: Doc<"threads">): Promise<boolean> => {
    const leaf = await leafRowOf(ctx, thread);

    if (!leaf) {
        return false;
    }

    const { rows } = await walkPath(ctx, thread._id, leaf, { limit: SCAN_ROWS });

    for (const row of rows) {
        const part = agentSwitchOf(row);

        if (part) {
            return part.mode === "native";
        }

        if ((row.message as { role?: string } | undefined)?.role === "user") {
            return false;
        }
    }

    return false;
};
