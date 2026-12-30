/** What stands behind a prompt an API key of the person's sent, read from the key's own row. */
import type { QueryCtx } from "../../_generated/server";
import { isRecord } from "../../lib/storage-sign";
import type { TurnOrigin } from "./origin";

/** A name the computer and the chat can show: one line, and short. */
const shownName = (name: string | undefined): string =>
    (name ?? "")
        .replaceAll(/\p{C}+/gu, " ")
        .trim()
        .slice(0, 64) || "API key";

/** Whether a key's stored permissions let it start and write to chats on a computer. Anything that cannot be read lets it do nothing. */
const mayWrite = (permissions: string | undefined): boolean => {
    try {
        const parsed: unknown = JSON.parse(permissions ?? "");
        const actions = isRecord(parsed) ? parsed.computer_chats : undefined;

        return Array.isArray(actions) && actions.includes("write");
    } catch {
        return false;
    }
};

/** The person's key as it stands on the primary now, or null when it is gone, off, past its time or without the permission. */
export const liveKeyOf = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, apiKeyId: string): Promise<TurnOrigin | null> => {
    const key = await ctx.db.apikey.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("apikey", apiKeyId), referenceId: userId } });

    return key === null || key.enabled === false || (key.expiresAt !== undefined && key.expiresAt <= ctx.now) || !mayWrite(key.permissions)
        ? null
        : { id: apiKeyId, kind: "api_key", name: shownName(key.name) };
};
