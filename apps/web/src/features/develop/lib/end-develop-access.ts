import type { QueryClient } from "@tanstack/react-query";

import { DEVELOP_QUERY_ROOT, endDevelopGrant } from "./use-develop";

/**
 * Drops everything Develop read for `accounts` once their access to a host has ended: its reads are cached for minutes and must not
 * outlive the access. An account that is not known is left out of the list; with none left, every account's reads go.
 */
export const endDevelopAccess = (queryClient: Pick<QueryClient, "removeQueries">, accounts: ReadonlyArray<string | undefined>): void => {
    const known = [...new Set(accounts.filter((account): account is string => account !== undefined))];

    // Mounted lists keep their own copy of what they showed: ending the grant drops those too, at once, and tells the other
    // tabs. The grant moves per account, only for the ones named, so another account on screen by now keeps its own unsaved
    // text, and no read of which account that is (a ref a passive effect updates, so possibly behind) decides it.
    endDevelopGrant(known.length === 0 ? undefined : known);

    const toPurge = known.length === 0 ? [undefined] : known;

    for (const account of toPurge) {
        queryClient.removeQueries({ queryKey: account === undefined ? [DEVELOP_QUERY_ROOT] : [DEVELOP_QUERY_ROOT, account] });
    }
};
