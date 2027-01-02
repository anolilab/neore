/**
 * The one question "is a model request in flight for this chat", for every request that sends a chat's text to a model outside a run.
 * Each kind takes a dispatch claim on the chat's own shard, in the transaction that checks the chat is open (`closedToModelRequests`),
 * and holds it until the request is answered or its claim lapses. A path that closes a chat or removes it (the lock, the trash, a
 * delete, the retention sweep, an account's erasure) asks here in its own mutation on that shard, so it either sees the claim and waits,
 * or lands first and no request begins. A new kind of request is one entry in {@link requestKinds}; `model-requests.guard.test.ts`
 * fails while a dispatch scope is missing from it.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { MODEL_REQUEST_BUSY_CODE } from "../chat/lib/model-request-codes";
import type { QueryCtx } from "../_generated/server";
import { FOLLOWUP_DISPATCH_SCOPE } from "../lib/claim-once";
import { REMEMBER_DISPATCH_SCOPE, rememberDispatchInFlight } from "../memory/remember-dispatch";
import { followupDispatchInFlight } from "./followup-suggestions";
import { TITLE_DISPATCH_SCOPE, titleDispatchInFlight } from "./thread-title";

type Reader = Pick<QueryCtx, "db">;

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
    ] as const satisfies ReadonlyArray<{
        inFlight: (ctx: Reader, threadId: Id<"threads">) => Promise<boolean>;
        kind: string;
        refusal: string;
        scope: string;
    }>;

/** The claim scopes the kinds take, for the guard test that no dispatch claim goes unasked. */
export const modelRequestScopes = (): string[] => requestKinds().map((entry) => entry.scope);

export type ModelRequestKind = ReturnType<typeof requestKinds>[number]["kind"];

const firstInFlight = async (ctx: Reader, threadId: Id<"threads">) => {
    for (const entry of requestKinds()) {
        if (await entry.inFlight(ctx, threadId)) {
            return entry;
        }
    }

    return null;
};

/** The kind of a model request being sent for this chat, or `null` when none is. */
export const modelRequestInFlight = async (ctx: Reader, threadId: Id<"threads">): Promise<ModelRequestKind | null> => {
    const entry = await firstInFlight(ctx, threadId);

    return entry === null ? null : entry.kind;
};

/** The refusal of a lock, a trash or a delete that meets a request in flight: the same `CONFLICT` a person is already shown for a suggestion. */
export const refuseWhileModelRequestInFlight = async (ctx: Reader, threadId: Id<"threads">): Promise<void> => {
    const entry = await firstInFlight(ctx, threadId);

    if (entry !== null) {
        throw new LunoraError("CONFLICT", entry.refusal, { data: { code: MODEL_REQUEST_BUSY_CODE } });
    }
};
