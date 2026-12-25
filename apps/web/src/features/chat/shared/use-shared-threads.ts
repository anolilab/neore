"use client";

import type { QueryClient } from "@tanstack/react-query";
import { CancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { useCRPC } from "@/lib/lunora/crpc";

import type { SharedRead, SharedThreadPage } from "./shared-threads";
import { mergeSharedThreads, readAllPages } from "./shared-threads";

const QUERY_ROOT = "shared-threads";

/** How often the Shared view reads again while it is on screen: the lists live in `.global()` tables, which push nothing to a subscription. */
export const SHARED_REFRESH_MS = 60_000;

const PAGE_SIZE = 50;

/** How many times a read starts over after the person left and came back, before it gives up and leaves the next refetch to read. */
const MAX_RESTARTS = 2;

/** An organization read found that the account or organization changed while it ran. */
class SwitchedError extends Error {}

/** Counts every change of account or organization, so a switch away and back (A, B, A) still shows as a change to a read that began in A. */
const hasSwitched = (generation: { current: number }, startedIn: number): boolean => generation.current !== startedIn;

/**
 * Counts the reads of the lists a change has asked for. It is part of every page's key, so a read that follows a share, an unshare or an
 * accepted invite never joins a page request that began before it.
 */
const refreshes = { generation: 0 };

/** Reads both lists again: after a share is made, changed or revoked, an invite is accepted, or a row turns out to be stale. */
export const invalidateSharedThreads = async (queryClient: QueryClient): Promise<void> => {
    refreshes.generation += 1;
    // A read still out (with no data yet, so a refetch would join it) is cancelled: the one that follows asks for fresh pages.
    await queryClient.cancelQueries({ queryKey: [QUERY_ROOT] });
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
    // The count of account and organization changes so far. The server reads the organization from the session, not from the call, so a page asked for
    // after a switch comes from the new organization: a read that began in another one stops before it keeps such a page.
    const generation = useRef(0);
    const currentContext = useRef(`${userId ?? ""}|${organizationId ?? ""}`);
    const context = `${userId ?? ""}|${organizationId ?? ""}`;

    useEffect(() => {
        generation.current += 1;
        currentContext.current = context;
    }, [context]);

    // The ref is how the read learns of a switch: it is deliberately not part of the key, which already names the organization.
    // eslint-disable-next-line @tanstack/query/exhaustive-deps
    return useQuery({
        enabled: userId !== undefined,
        queryFn: async (): Promise<SharedRead> => {
            // `fetchQuery` with no staleness, so a refetch reaches the network: the pages are cached by their cursor.
            // The pages are the account's (and the organization's): their keys say whose, so a page still in flight when the account
            // changes is never joined by the next account's read.
            // A read that begins after the context it was made for has gone (a paused or late call) asks for nothing: any generation it
            // took now would be the new context's, and its pages would be kept under this key.
            if (currentContext.current !== context) {
                throw new CancelledError();
            }

            const refreshedAt = refreshes.generation;
            const none: SharedRead = { incomplete: false, rows: [] };

            // A switch while the read is on its way: if the person is back where the read began (A, B, A) it starts over, as nothing it
            // has can be trusted; if they are elsewhere it is cancelled, and keeps nothing under this key.
            for (let attempt = 0; ; attempt += 1) {
                const startedIn = generation.current;
                // One page of either list. A page that began before a switch, or answers after one, is not the new context's to keep: it
                // is dropped from the cache and the read stops (the invites are the account's, the organization's follow the session's).
                const readGuarded = async (options: { queryKey: ReadonlyArray<unknown> }, ...parts: unknown[]) => {
                    if (hasSwitched(generation, startedIn)) {
                        throw new SwitchedError();
                    }

                    const queryKey = [...options.queryKey, ...parts, refreshedAt];
                    const page = await queryClient.fetchQuery({ ...options, queryKey, staleTime: 0 } as never);

                    if (hasSwitched(generation, startedIn)) {
                        queryClient.removeQueries({ queryKey });

                        throw new SwitchedError();
                    }

                    return page as SharedThreadPage;
                };
                const readInvites = async (cursor: string | null) =>
                    await readGuarded(crpc.chat.sharing.listThreadsSharedWithMe.queryOptions({ cursor, limit: PAGE_SIZE }), userId);
                const readOrganization = async (cursor: string | null) =>
                    await readGuarded(crpc.chat.sharing.listOrganizationSharedThreads.queryOptions({ cursor, limit: PAGE_SIZE }), userId, organizationId);

                try {
                    const [invites, shared] = await Promise.all([readAllPages(readInvites), organizationId === null ? none : readAllPages(readOrganization)]);

                    return { incomplete: invites.incomplete || shared.incomplete, rows: mergeSharedThreads(invites.rows, shared.rows) };
                } catch (error) {
                    if (!(error instanceof SwitchedError)) {
                        throw error;
                    }

                    if (currentContext.current !== context || attempt >= MAX_RESTARTS) {
                        throw new CancelledError();
                    }
                }
            }
        },
        queryKey: [QUERY_ROOT, userId ?? null, organizationId],
        refetchInterval: isVisible ? SHARED_REFRESH_MS : false,
        // The list on screen reads on every focus; the sidebar's read only when it is a minute old, so a new share shows the section
        // without a reload and a focus never loops.
        refetchOnWindowFocus: isVisible ? "always" : true,
        staleTime: isVisible ? 0 : SHARED_REFRESH_MS,
    });
};

/** What the sidebar shows: whether the Shared section is offered and how many chats it holds, and whether the account last chose it (saved per account, in this browser). */
export const useSharedView = () => {
    const { data: session } = useAuthSession();
    const { data: read, isError, isLoading } = useSharedThreads();
    const userId = session?.user?.id;
    const chosen = useUIStateStore((state) => userId !== undefined && state.preferences.sharedViewUsers?.[userId] === true);
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);
    // While the lists load the saved choice is kept; once they have loaded, no row (a grant or an organization share) means nothing to
    // switch to, so the list is the person's own and an empty Shared view is never the default.
    // A read that failed with nothing in hand keeps Shared reachable, so its error panel and "Try again" can be; only a read that succeeded
    // with two empty lists sends the view back to the own chats.
    const hasRows = (read?.rows.length ?? 0) > 0 || read?.incomplete === true;
    const canShow = isLoading || (isError && read === undefined) || hasRows;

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

    // With nothing shared the saved choice waits, and the list shows the own chats.
    const isShared = canShow && chosen;

    // Offered only once a read found something: somebody nothing was shared with never sees it, not even while the read is out or has failed.
    return { count: read?.rows.length ?? 0, isOffered: isShared || hasRows, isShared, setShared };
};
