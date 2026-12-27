import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";

/** Where a send whose answer was lost went: the chat it was saved into (`""` once that is deleted for good), and whether that chat still takes the caller's write. */
export type SavedStart = { outcome: "denied" | "gone" | "locked" | "ok" | "trashed"; threadId: string } | { outcome: "none" };

/** Asks the server where the send under `clientMessageId` ended up (`lookupSavedStart`). */
export const findSavedStart = async (client: Pick<LunoraClient, "query">, clientMessageId: string): Promise<SavedStart> =>
    await client.query(api.chat.start_claim.lookupSavedStart, { clientMessageId });
