"use client";

import type { FC } from "react";
import { useEffect, useSyncExternalStore } from "react";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";

/** How long the status region stays empty between two announcements, so the second is a change even when its words match the first. */
export const ANNOUNCE_GAP_MS = 60;

/**
 * What the Shared view says to a screen reader, kept outside the list: a refusal can send the person back to Mine, which takes the
 * list away before its words have been spoken. The words belong to one account in one organization (`context`) and show only there.
 */
const current = { context: "", listeners: new Set<() => void>(), timer: undefined as ReturnType<typeof setTimeout> | undefined, words: "" };

const publish = (words: string, context: string): void => {
    current.words = words;
    current.context = context;

    for (const listener of current.listeners) {
        listener();
    }
};

/** Says `words` after a gap: the region is emptied first, so a refusal worded exactly like the one before is still a change. */
export const announceShared = (words: string, context: string): void => {
    publish("", context);
    clearTimeout(current.timer);
    current.timer = setTimeout(publish, ANNOUNCE_GAP_MS, words, context);
};

const subscribe = (listener: () => void): (() => void) => {
    current.listeners.add(listener);

    return () => {
        current.listeners.delete(listener);
    };
};

const readWords = (): string => current.words;

/** The words and the timer of a context that is no longer the person's are dropped, not kept hidden: they must not come back with it. */
const clearOtherContext = (context: string): void => {
    if (current.context === context) {
        return;
    }

    clearTimeout(current.timer);
    publish("", context);
};

/** The status region for `announceShared`: mounted with the thread list, which outlives the Shared view. */
const SharedAnnouncer: FC = () => {
    const words = useSyncExternalStore(subscribe, readWords, () => "");
    const { data: session } = useAuthSession();
    const { data: organization } = useAuthActiveOrganization();
    const context = `${session?.user?.id ?? ""}|${organization?.id ?? ""}`;

    useEffect(() => {
        clearOtherContext(context);
    }, [context]);

    return (
        <p aria-live="polite" className="sr-only" role="status">
            {current.context === context ? words : ""}
        </p>
    );
};

export default SharedAnnouncer;
