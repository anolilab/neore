import type { RefObject } from "react";
import { useLayoutEffect, useMemo, useRef } from "react";

import type { ScopedCache } from "@/offline/cache";

import { returnedPrompts } from "./returned-prompts";
import { NEW_CHAT_DRAFT_KEY } from "./saved-draft";
import type { SavedDraftSource } from "./use-saved-draft";

interface DraftSourceOptions {
    cache: ScopedCache | undefined;
    chatKey: string;
    /** Set when the server refused the chat: nothing of it is kept, as with its saved messages. */
    isRefused: RefObject<boolean>;
    /** A chat reopened from a returned prompt, or a share's box: their words are not the chat's own to come back to. */
    isUnsaved: boolean;
    threadId: string | undefined;
}

/** Where the box's unsent words are kept (`saved-draft.ts`): per chat in the offline cache, with one slot for the new chat. */
export const useDraftSource = ({ cache, chatKey, isRefused, isUnsaved, threadId }: DraftSourceOptions): SavedDraftSource | undefined => {
    const latest = useRef({ cache, chatKey });

    // A layout effect, so the box's own effects read this render's values.
    useLayoutEffect(() => {
        latest.current = { cache, chatKey };
    });

    const key = threadId ?? (isUnsaved ? undefined : NEW_CHAT_DRAFT_KEY);
    const hasCache = cache !== undefined;

    return useMemo<SavedDraftSource | undefined>(() => {
        if (key === undefined || !hasCache) {
            return undefined;
        }

        return {
            canSave: () => !isRefused.current && !returnedPrompts.isRefused(latest.current.chatKey),
            isDuplicate: (text) => returnedPrompts.list(latest.current.chatKey).some((item) => item.prompt === text.trim()),
            key,
            storage: {
                load: async (draftKey) => await latest.current.cache?.loadDraft(draftKey),
                save: async (draftKey, saved) => {
                    await latest.current.cache?.saveDraft(draftKey, saved);
                },
            },
        };
    }, [hasCache, isRefused, key]);
};
