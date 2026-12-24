import { useEffect, useRef, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { useOffline } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { AskContext, HostFailure, HostResult } from "./ask-host";
import { isDenial } from "./ask-host";

export interface ReadContext extends AskContext {
    /** The account the read runs for. An answer that names another one is not this screen's. */
    userId: string;
}

export interface HostRead<T> {
    data: T | undefined;
    /** Why the last read brought nothing. `data` is then the read before it, or nothing after a denial. */
    failure: HostFailure | undefined;
    isReading: boolean;
    /** When the read that brought `data` STARTED: what is shown is at least that old. */
    readAt: number | undefined;
    refresh: () => void;
}

interface State<T> {
    data: T | undefined;
    failure: HostFailure | undefined;
    isReading: boolean;
    readAt: number | undefined;
    scope: string;
}

const emptyState = (scope: string): State<never> => {
    return { data: undefined, failure: undefined, isReading: false, readAt: undefined, scope };
};

const settle = <T>(current: State<T>, result: HostResult<T>, startedAt: number): State<T> => {
    if (result.status === "ok") {
        return { ...current, data: result.value, failure: undefined, isReading: false, readAt: startedAt };
    }

    return { ...isDenial(result.status) ? emptyState(current.scope) : current, failure: result.status, isReading: false };
};

/**
 * One read of the Git host for the screen: once when it opens, again on `refresh` and on a reconnect. Nothing is polled. A read that a
 * newer one (or another account, or another `key`) replaced is aborted and paints nothing. `show` paints a first part of the answer
 * early, only while the screen has nothing: a refresh keeps the whole earlier answer until the new one is whole.
 */
export const useHostRead = <T>(key: string, read: (context: ReadContext & { show: (part: T) => void }) => Promise<HostResult<T>>): HostRead<T> => {
    const { hasToken, status, user } = useAuth();
    const { refreshTick, reportRead } = useOffline();
    const userId = status === "signed-in" ? user?.id : undefined;
    const scope = `${userId ?? ""}:${key}`;
    const [state, setState] = useState<State<T>>(() => emptyState(scope));
    const [asked, setAsked] = useState(0);

    useEffect(() => {
        if (userId === undefined || !hasToken) {
            // The read in flight ended with the token: what it left on screen stays, with its age.
            setState((current) => {
                return { ...current, isReading: false };
            });

            return undefined;
        }

        const controller = new AbortController();
        const { signal } = controller;
        const startedAt = Date.now();

        setState((current) => {
            return { ...current.scope === scope ? current : emptyState(scope), isReading: true };
        });
        settleQuietly(async () => {
            const show = (part: T): void => {
                if (!signal.aborted) {
                    setState((current) => {
                        if (current.data !== undefined) {
                            return current;
                        }

                        return { ...current, data: part, failure: undefined, readAt: startedAt };
                    });
                }
            };
            const result = await read({ reportRead, show, signal, userId });

            if (!signal.aborted) {
                setState((current) => settle(current, result, startedAt));
            }
        });

        return () => controller.abort();
        // `scope` stands for everything `read` closes over; `reportRead` is stable.
    }, [asked, hasToken, refreshTick, reportRead, scope, userId]);

    // Between a change of account (or key) and the effect above, the state is still the one before it.
    const shown = state.scope === scope ? state : emptyState(scope);

    return {
        data: shown.data,
        failure: shown.failure,
        isReading: shown.isReading,
        readAt: shown.readAt,
        refresh: () => setAsked((count) => count + 1),
    };
};

/** Runs `act` for each press of the screen's Refresh (`pressed` counts them), and not for the count the screen part opened on. */
export const useOnRefresh = (pressed: number, act: () => void): void => {
    const seen = useRef(pressed);

    useEffect(() => {
        if (seen.current === pressed) {
            return;
        }

        seen.current = pressed;
        act();
    }, [act, pressed]);
};

/** Reads again on Refresh what had failed. What was read stays: a list keeps the pages and the place the person is at. */
export const useRetryOnRefresh = (pressed: number, { failure, refresh }: Pick<HostRead<unknown>, "failure" | "refresh">): void =>
    useOnRefresh(pressed, () => {
        if (failure !== undefined) {
            refresh();
        }
    });

export interface HostPage<Item, Cursor> {
    items: Item[];
    /** Where the next page starts, or `undefined` on the last one. */
    next: Cursor | undefined;
}

export interface HostPages<Item, Cursor> extends HostRead<HostPage<Item, Cursor>> {
    hasMore: boolean;
    isLoadingMore: boolean;
    /** Every item read so far, in the host's order. */
    items: Item[];
    loadMore: () => Promise<void>;
    /** Why the last further page did not load; the pages before it stay. */
    moreFailure: HostFailure | undefined;
}

interface More<Item, Cursor> {
    failure: HostFailure | undefined;
    isLoading: boolean;
    /** The first page these follow: they leave the screen with it. */
    of: HostPage<Item, Cursor> | undefined;
    pages: HostPage<Item, Cursor>[];
}

/**
 * A list of the host read page by page. The first page is a `useHostRead`; further ones are asked for by the person. A page that answers
 * after the first one was read again belongs to a list that is gone, and is dropped.
 */
export const useHostPages = <Item, Cursor>(
    key: string,
    readPage: (cursor: Cursor | undefined, context: ReadContext) => Promise<HostResult<HostPage<Item, Cursor>>>,
): HostPages<Item, Cursor> => {
    const { reportRead } = useOffline();
    const userId = useAuth().user?.id;
    const first = useHostRead<HostPage<Item, Cursor>>(key, async (context) => await readPage(undefined, context));
    const [more, setMore] = useState<More<Item, Cursor>>({ failure: undefined, isLoading: false, of: undefined, pages: [] });
    // Answers at the press, before the next render: two presses load one page.
    const loadingFor = useRef<HostPage<Item, Cursor> | undefined>(undefined);
    const page = first.data;
    const isOwn = page !== undefined && more.of === page;
    const pages = isOwn ? more.pages : [];
    const next = (pages.at(-1) ?? page)?.next;

    const loadMore = async (): Promise<void> => {
        if (page === undefined || next === undefined || userId === undefined || loadingFor.current === page) {
            return;
        }

        loadingFor.current = page;
        setMore({ failure: undefined, isLoading: true, of: page, pages });

        const result = await readPage(next, { reportRead, signal: new AbortController().signal, userId });

        if (loadingFor.current === page) {
            loadingFor.current = undefined;
        }

        // The account may not see this any more: the first page is asked again, and its refusal clears the list.
        if (result.status !== "ok" && isDenial(result.status)) {
            first.refresh();
        }

        setMore((current) => {
            if (current.of !== page) {
                return current;
            }

            return result.status === "ok"
                ? { failure: undefined, isLoading: false, of: page, pages: [...pages, result.value] }
                : { failure: result.status, isLoading: false, of: page, pages };
        });
    };

    return {
        ...first,
        hasMore: next !== undefined,
        isLoadingMore: isOwn && more.isLoading,
        items: [...page?.items ?? [], ...pages.flatMap((loaded) => loaded.items)],
        loadMore,
        moreFailure: isOwn ? more.failure : undefined,
    };
};
