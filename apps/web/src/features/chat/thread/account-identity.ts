import { currentUserId } from "@/lib/auth/current-user";

import { useDraftTaskStore } from "./draft-task-store";

/**
 * Who a flow belongs to: the account epoch (it counts the in-app switches and sign-outs) and the signed-in user id (it catches a
 * change that never went through the switch action: a sign-in in another tab, an expired session and a new account).
 */
export interface AccountIdentity {
    epoch: number;
    userId: string;
}

/** The account as it is right now, read outside React (the auth client's session store and the epoch), so it stays current after any component unmounts. */
export const currentAccount = (): AccountIdentity => {
    return { epoch: useDraftTaskStore.getState().epoch, userId: currentUserId() ?? "" };
};

/** Whether two captures are the same account: a flow started under one must not act for another. */
export const sameAccount = (a: AccountIdentity | undefined, b: AccountIdentity | undefined): boolean =>
    a !== undefined && b !== undefined && a.epoch === b.epoch && a.userId === b.userId;
