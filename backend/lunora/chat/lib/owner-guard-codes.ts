/**
 * The two refusals that keep a collaborator from ending or closing what the owner's run waits on. Carried as `data.code` on
 * the error (a stop) or `code` in the body (a send), so a client words them and the public routes map them to 409.
 *
 * No imports: the web app bundles this file (`@neore/backend/chat/owner-guard-codes`).
 */

/** A stop by someone who is not the thread's owner, while a run of the owner's would be stopped. */
export const OWNER_RUN_CODE = "OWNER_RUN";

/** A send by someone who is not the thread's owner, while the owner has a request open that only they can answer. */
export const OWNER_REQUEST_OPEN_CODE = "OWNER_REQUEST_OPEN";
