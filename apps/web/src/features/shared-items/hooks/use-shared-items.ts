import { api } from "@neore/backend/api";
import { useQuery } from "@tanstack/react-query";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useLunora } from "@/lib/lunora/crpc";

import type { SharedItemsRead } from "../lib/shared-item";
import { readSharedItems } from "../lib/shared-item";

export const SHARED_ITEMS_ROOT = "shared-items";

/** How often the open list reads again: an invite used or an access ended by someone else is written on their shard, which pushes nothing here. */
const REFRESH_MS = 60_000;

/** Everything the person shares now. Read whole each time, on opening, on every focus and once a minute while it is open. */
export const useSharedItems = () => {
    const client = useLunora();
    const userId = useAuthSession().data?.user.id;

    return useQuery({
        enabled: userId !== undefined,
        queryFn: async (): Promise<SharedItemsRead> =>
            await readSharedItems(async (cursor) => await client.query(api.shared_items.functions.listSharedItems, { cursor })),
        // The account is in the key, so a switch never shows the other's shares.
        queryKey: [SHARED_ITEMS_ROOT, userId],
        refetchInterval: REFRESH_MS,
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
        staleTime: 0,
    });
};
