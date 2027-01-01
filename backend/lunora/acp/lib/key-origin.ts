/** What stands behind a prompt an API key of the person's sent, read from the key's own row, and which chats a key may write to. */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { isOpenToOthers } from "../../agent/others-words";
import { isThreadLocked } from "../../lib/thread-lock";
import { hasScope, parseScopes } from "../../public-api/scopes";
import { isHostRunThread } from "./host-thread";
import type { TurnOrigin } from "./origin";

/** A name the computer and the chat can show: one line, and short. */
const shownName = (name: string | undefined): string =>
    (name ?? "")
        .replaceAll(/\p{C}+/gu, " ")
        .trim()
        .slice(0, 64) || "API key";

/** The person's key as it stands on the primary now, or null when it is gone, off, past its time or without the permission. */
export const liveKeyOf = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, apiKeyId: string): Promise<TurnOrigin | null> => {
    const key = await ctx.db.apikey.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("apikey", apiKeyId), referenceId: userId } });

    return key === null ||
        key.enabled === false ||
        (key.expiresAt !== undefined && key.expiresAt <= ctx.now) ||
        !hasScope(parseScopes(key.permissions), "computer_chats", "write")
        ? null
        : { id: apiKeyId, kind: "api_key", name: shownName(key.name) };
};

/** Whether a key may write here: a chat of the person's own that runs on a computer, open and theirs alone. Any other reads as missing, but one shared. */
export const chatRefusal = (thread: Doc<"threads"> | null, userId: string): "not_found" | "shared" | undefined => {
    if (thread?.userId !== userId || thread.deleted === true || thread.deletingAt !== undefined || !isHostRunThread(thread) || isThreadLocked(thread)) {
        return "not_found";
    }

    // No chat on a computer can be shared today (`refuseHostThread`), but one can belong to a team.
    return thread.teamId !== undefined || isOpenToOthers(thread) ? "shared" : undefined;
};
