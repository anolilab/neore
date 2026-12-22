import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { removeSecretSpans, secretSpans } from "@neore/ai/utils";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

export const SECRET_GUARD_FLAG = "composer-secret-guard";

interface ComposerSecretGuardOptions {
    /** Replaces the draft. */
    setText: (text: string) => void;
    /** The draft as rendered. */
    text: string;
}

/**
 * Holds a send back once when the draft looks like a secret (the shared detector, run in the browser: nothing is sent anywhere to
 * decide), and shows the choices. The first press of send on such a draft is refused and noted; the same draft goes out on the next
 * press or on "Send anyway", and any edit makes it a new draft that is checked again. A paste of such text shows the notice at once.
 * Off unless the `composer-secret-guard` flag is on. Nothing here blocks an edit.
 */
export const useComposerSecretGuard = ({ setText, text }: ComposerSecretGuardOptions) => {
    const isEnabled = useFeatureFlagEnabled(SECRET_GUARD_FLAG) === true;
    // The draft is looked at only once a paste or a send has found something, and only while it is not empty, so a plain draft
    // is never scanned as it is typed.
    const [isWatching, setIsWatching] = useState(false);
    const noted = useRef<string | null>(null);
    const watched = useDeferredValue(text);
    const spans = useMemo(() => (isEnabled && isWatching ? secretSpans(watched) : []), [isEnabled, isWatching, watched]);

    // An edit makes a new draft: what was noted about the old one no longer holds, and an empty composer is done being watched.
    useEffect(() => {
        if (noted.current !== text) {
            noted.current = null;
        }

        if (text === "") {
            setIsWatching(false);
        }
    }, [text]);

    /** True when `draft` must not go out yet: it looks like a secret and the person has not been told about this draft. */
    const holdsSend = useCallback(
        (draft: string): boolean => {
            if (!isEnabled || noted.current === draft || secretSpans(draft).length === 0) {
                return false;
            }

            noted.current = draft;
            setIsWatching(true);

            return true;
        },
        [isEnabled],
    );

    /** Call with the plain text of a paste: a secret in it shows the notice before any send. A paste over the cap becomes a file and is not read. */
    const notePaste = useCallback(
        (pasted: string): void => {
            if (isEnabled && pasted.length <= MAX_PROMPT_CHARS && secretSpans(pasted).length > 0) {
                setIsWatching(true);
            }
        },
        [isEnabled],
    );

    /** Marks `draft` as one the person chose to send as it is. */
    const allow = useCallback((draft: string): void => {
        noted.current = draft;
    }, []);

    // Read again from the draft as it is now: the watched copy can be a keystroke behind.
    const remove = useCallback((): void => {
        setText(removeSecretSpans(text, secretSpans(text)));
    }, [setText, text]);

    return { allow, hasSecret: spans.length > 0, holdsSend, notePaste, remove };
};
