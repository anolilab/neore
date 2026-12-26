/**
 * No new session for an account that is being deleted.
 *
 * The erasure ends the account's sessions first and removes each kind of data once, in order. The account can still be signed in to until its
 * auth records go, much later, so without this a person who signs in meanwhile would write data behind steps that already ran. A deletion that
 * failed lets them in again, to ask for it a second time.
 */
import { APIError } from "better-auth/api";

export const ACCOUNT_BEING_DELETED = "ACCOUNT_BEING_DELETED";

/** `databaseHooks.session.create.before`, over a read on the account's own shard. */
export const refuseSessionWhileDeleting =
    (isDeletionUnderway: (userId: string) => Promise<boolean>) =>
    async (session: { userId: unknown }): Promise<void> => {
        if (await isDeletionUnderway(String(session.userId))) {
            throw new APIError("FORBIDDEN", { code: ACCOUNT_BEING_DELETED, message: "This account is being deleted." });
        }
    };
