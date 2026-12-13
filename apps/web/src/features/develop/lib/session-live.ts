import { authClient } from "@/lib/auth/client";

import { isGrantCurrent, lastSeenAccount } from "./use-develop";

/**
 * Whether the browser session holds `account` under `grant` right now: for work that outlives the component that began it, which cannot
 * ask a hook. The session store is read live, so it is right after the Develop consumer that began the work is gone; when the store holds
 * no user (it is filled by its own subscribers), the account the last mounted consumer saw stands in.
 */
export const isSessionUnder = (account: string | undefined, grant: number): boolean => {
    const now = authClient.$store.atoms.session?.get().data?.user.id ?? lastSeenAccount();

    return account !== undefined && now === account && isGrantCurrent(account, grant);
};
