import { useEffect, useLayoutEffect, useRef } from "react";
import { AppState } from "react-native";

import type { DraftStore } from "./draft-store";
import type { SavedDraftOptions } from "./saved-draft";
import { keepDraft } from "./saved-draft";
import { subscribeToAppState } from "./use-app-active";

/** What the chat screen says about the draft it keeps; the box adds the draft and what makes the text safe to write. */
export type SavedDraftSource = Omit<SavedDraftOptions, "draft" | "storable">;

/**
 * Keeps the box's words under the chat's key (`keepDraft`): restored when the chat opens, written after a pause, when the app goes to the
 * background, and when the chat is left. A key that changes (a new chat got its thread) takes the words along and removes the old one.
 */
export const useSavedDraft = (draft: DraftStore, source: SavedDraftSource | undefined, storable: (text: string) => string | undefined): void => {
    const current = useRef({ source, storable });
    const key = source?.key;
    const isKept = source !== undefined;

    // A layout effect, so the cleanup of the effect below already sees the key the box moves to.
    useLayoutEffect(() => {
        current.current = { source, storable };
    });

    useEffect(() => {
        const latest = current.current.source;

        if (latest === undefined || key === undefined) {
            return undefined;
        }

        const kept = keepDraft({ ...latest, draft, storable: (text) => current.current.storable(text) });
        const unsubscribe = subscribeToAppState(() => {
            if (AppState.currentState !== "active") {
                kept.flush();
            }
        });

        kept.restore();

        return () => {
            unsubscribe();
            // Leaving writes what is waiting; a changed key means the words moved on to the chat that has its own now.
            const next = current.current.source?.key;

            kept.stop({ discard: next !== undefined && next !== key });
        };
        // `draft` is the screen's own store; the other options are read through `current`, which the latest commit sets.
    }, [draft, isKept, key]);
};
