/**
 * The one question "is a model request in flight for this chat", for every request that sends a chat's text to a model outside a run.
 * Each kind takes a claim on the chat's own shard, in the transaction that checks the chat is open (`closedToModelRequests`), and holds it
 * until the request is answered or its claim lapses. A path that closes a chat or removes it (the lock, the trash, a delete, the retention
 * sweep, an account's erasure) asks here in its own mutation on that shard, so it either sees the claim, or lands first and no request
 * begins. A new kind of request is one entry in {@link requestKinds}; `model-requests.guard.test.ts` fails while a begin is missing from it.
 *
 * A kind either makes the path wait or is cancelled by it (`cancelModelRequests`). A title, a suggestion and a remember request are answered
 * within seconds, so the path is refused (or waits) until they are. A summary of a long chat, a compaction and the summary of a hand-over run
 * up to a minute and nobody reads their result once the chat is closed, so the path ends their claim and lands at once: a run asks whether
 * its claim still stands right before it sends, and stores or writes nothing after. A call already sent is answered within its time limit
 * (`model-request-deadline.ts`) and dropped; it is not taken back, and a close that lands between that last ask and the send cannot stop it.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { MODEL_REQUEST_BUSY_CODE } from "../chat/lib/model-request-codes";
import type { MutationCtx } from "../_generated/server";
import { FOLLOWUP_DISPATCH_SCOPE } from "../lib/claim-once";
import { REMEMBER_DISPATCH_SCOPE, rememberDispatchInFlight } from "../memory/remember-dispatch";
import { followupDispatchInFlight } from "./followup-suggestions";
import { cancelSwitchSummary, SWITCH_SUMMARY_SCOPE, switchSummaryInFlight } from "./switch-summary-claim";
import { THREAD_FOLD_CLAIM_SCOPE } from "./thread-compaction-logic";
import { cancelFold, foldInFlight } from "./thread-summaries";
import { TITLE_DISPATCH_SCOPE, titleDispatchInFlight } from "./thread-title";

type Writer = Pick<MutationCtx, "db">;

interface RequestKind {
    /** Present: the request is cancelled by a path that closes the chat, which then lands. Absent: the path waits for it. */
    cancel?: (ctx: Writer, threadId: Id<"threads">) => Promise<void>;
    inFlight: (ctx: Writer, threadId: Id<"threads">) => Promise<boolean>;
    kind: string;
    refusal: string;
    scope: string;
}

/** A function, not a constant: these modules import this one through the paths that ask, and a list built at import time would hold a function that is not there yet. */
const requestKinds = () =>
    [
        {
            inFlight: titleDispatchInFlight,
            kind: "title",
            refusal: "A title is being generated for this chat. Try again in a moment.",
            scope: TITLE_DISPATCH_SCOPE,
        },
        {
            inFlight: followupDispatchInFlight,
            kind: "suggestion",
            refusal: "A suggestion is being generated for this chat. Try again in a moment.",
            scope: FOLLOWUP_DISPATCH_SCOPE,
        },
        {
            inFlight: rememberDispatchInFlight,
            kind: "memory",
            refusal: "A memory is being saved from this chat. Try again in a moment.",
            scope: REMEMBER_DISPATCH_SCOPE,
        },
        {
            cancel: cancelFold,
            inFlight: foldInFlight,
            kind: "summary",
            refusal: "A summary of this chat is being made. Try again in a moment.",
            scope: THREAD_FOLD_CLAIM_SCOPE,
        },
        {
            cancel: cancelSwitchSummary,
            inFlight: switchSummaryInFlight,
            kind: "handover",
            refusal: "A hand-over of this chat to another agent is being prepared. Try again in a moment.",
            scope: SWITCH_SUMMARY_SCOPE,
        },
    ] as const satisfies ReadonlyArray<RequestKind>;

/** The claim scopes the kinds take, for the guard test that no request goes unasked. */
export const modelRequestScopes = (): string[] => requestKinds().map((entry) => entry.scope);

const kinds = (): ReadonlyArray<RequestKind> => requestKinds();

/** The first kind that makes a path wait and is in flight. */
const firstToWaitFor = async (ctx: Writer, threadId: Id<"threads">): Promise<RequestKind | null> => {
    for (const entry of kinds()) {
        if (entry.cancel === undefined && (await entry.inFlight(ctx, threadId))) {
            return entry;
        }
    }

    return null;
};

/**
 * Ends the claims of the requests a path that closes the chat cancels instead of waiting for. Called in the same mutation as the close,
 * after the path's last refusal: an error takes it back with everything else, and a chat that is not closed is never cancelled.
 */
export const cancelModelRequests = async (ctx: Writer, threadId: Id<"threads">): Promise<void> => {
    for (const entry of kinds()) {
        if (entry.cancel !== undefined && (await entry.inFlight(ctx, threadId))) {
            await entry.cancel(ctx, threadId);
        }
    }
};

/** The kind of a model request being sent for this chat that a path must wait for, or `null` when none is. Reads only. */
export const modelRequestInFlight = async (ctx: Writer, threadId: Id<"threads">): Promise<string | null> => {
    const entry = await firstToWaitFor(ctx, threadId);

    return entry?.kind ?? null;
};

/** The refusal of a lock, a trash or a delete that meets a request it must wait for: the same `CONFLICT` a person is already shown for a suggestion. */
export const refuseWhileModelRequestInFlight = async (ctx: Writer, threadId: Id<"threads">): Promise<void> => {
    const entry = await firstToWaitFor(ctx, threadId);

    if (entry !== null) {
        throw new LunoraError("CONFLICT", entry.refusal, { data: { code: MODEL_REQUEST_BUSY_CODE } });
    }
};
