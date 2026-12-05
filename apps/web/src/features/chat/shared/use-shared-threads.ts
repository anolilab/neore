"use client";

import type { QueryClient } from "@tanstack/react-query";
import { CancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { useCRPC } from "@/lib/lunora/crpc";

import type { SharedRead } from "./shared-threads";
import { mergeSharedThreads, readAllPages } from "./shared-threads";

const QUERY_ROOT = "shared-threads";

/** How often the Shared view reads again while it is on screen: the lists live in `.global()` tables, which push nothing to a subscription. */
export const SHARED_REFRESH_MS = 60_000;

const PAGE_SIZE = 50;

/** Whether the session's organization is no longer `organizationId`, the one a read began in. */
const hasSwitched = (current: { current: string | null }, organizationId: string | null): boolean => current.current !== organizationId;

/** Reads both lists again: after a share is made, changed or revoked, an invite is accepted, or a row turns out to be stale. */
export const invalidateSharedThreads = async (queryClient: QueryClient): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] });
};

/**
 * Every chat shared with the caller, merged (`mergeSharedThreads`): the invites they accepted, and, with an active organization, the
 * chats its members shared with it. Keyed by account and organization, so a switch never shows the other organization's rows. The
 * header reads it to decide whether the switch shows; the list passes `isVisible` to keep it fresh every minute while it is on screen.
 */
export const useSharedThreads = ({ isVisible = false }: { isVisible?: boolean } = {}) => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { data: session } = useAuthSession();
    const { data: organization } = useAuthActiveOrganization();
    const userId = session?.user?.id;
    const organizationId = organization?.id ?? null;
    // The organization the session has now. The server reads the organization from the session, not from the call, so a page asked for
    // after a switch comes from the new organization: a read that began in another one stops before it keeps such a page.
    const currentOrganization = useRef(organizationId);

    useEffect(() => {
        currentOrganization.current = organizationId;
    }, [organizationId]);

    // The ref is how the read learns of a switch: it is deliberately not part of the key, which already names the organization.
    // eslint-disable-next-line @tanstack/query/exhaustive-deps
    return useQuery({
        enabled: userId !== undefined,
        queryFn: async (): Promise<SharedRead> => {
            // `fetchQuery` with no staleness, so a refetch reaches the network: the pages are cached by their cursor.
            // The pages are the account's (and the organization's): their keys say whose, so a page still in flight when the account
            // changes is never joined by the next account's read.
            const readInvites = async (cursor: string | null) => {
                const options = crpc.chat.sharing.listThreadsSharedWithMe.queryOptions({ cursor, limit: PAGE_SIZE });

                return await queryClient.fetchQuery({ ...options, queryKey: [...options.queryKey, userId], staleTime: 0 });
            };
            const readOrganization = async (cursor: string | null) => {
                if (hasSwitched(currentOrganization, organizationId)) {
                    throw new CancelledError();
                }

                const options = crpc.chat.sharing.listOrganizationSharedThreads.queryOptions({ cursor, limit: PAGE_SIZE });
                const queryKey = [...options.queryKey, userId, organizationId];
                const page = await queryClient.fetchQuery({ ...options, queryKey, staleTime: 0 });

                // The person switched while this page was on its way: it may be the new organization's. It is not kept under this key.
                if (hasSwitched(currentOrganization, organizationId)) {
                    queryClient.removeQueries({ queryKey });

                    throw new CancelledError();
                }

                return page;
            };
            const none: SharedRead = { incomplete: false, rows: [] };
            const [invites, shared] = await Promise.all([readAllPages(readInvites), organizationId === null ? none : readAllPages(readOrganization)]);

            return { incomplete: invites.incomplete || shared.incomplete, rows: mergeSharedThreads(invites.rows, shared.rows) };
        },
        queryKey: [QUERY_ROOT, userId ?? null, organizationId],
        refetchInterval: isVisible ? SHARED_REFRESH_MS : false,
        // The list on screen reads on every focus; the header's read only when it is a minute old, so a new share shows the switch
        // without a reload and a focus never loops.
        refetchOnWindowFocus: isVisible ? "always" : true,
        staleTime: isVisible ? 0 : SHARED_REFRESH_MS,
    });
};

/** What the sidebar shows: whether the Mine / Shared switch is offered, and which side the account last chose (saved per account, in this browser). */
export const useSharedView = () => {
    const { data: session } = useAuthSession();
    const { data: read, isError, isLoading } = useSharedThreads();
    const userId = session?.user?.id;
    const chosen = useUIStateStore((state) => userId !== undefined && state.preferences.sharedViewUsers?.[userId] === true);
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);
    // While the lists load the switch shows, and the saved choice is kept; once they have loaded, no row (a grant or an organization share)
    // means nothing to switch to, so the list is Mine and an empty Shared view is never the default.
    // A read that failed with nothing in hand keeps Shared reachable, so its error panel and "Try again" can be; only a read that succeeded
    // with two empty lists sends the view back to Mine.
    const canShow = isLoading || (isError && read === undefined) || (read?.rows.length ?? 0) > 0 || read?.incomplete === true;

    const setShared = useCallback(
        (isShared: boolean) => {
            if (userId === undefined) {
                return;
            }

            const { sharedViewUsers = {} } = useUIStateStore.getState().preferences;
            const others = Object.fromEntries(Object.entries(sharedViewUsers).filter(([id]) => id !== userId));

            setUserPreferences({ sharedViewUsers: isShared ? { ...others, [userId]: true } : others });
        },
        [setUserPreferences, userId],
    );

    // With nothing shared the saved choice waits, and the list shows Mine.
    return { canShow, isShared: canShow && chosen, setShared };
};
