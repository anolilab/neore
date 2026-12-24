import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { containsSecret, removeSecretSpans, secretSpans } from "@neore/ai/utils";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

import { offeredSecret } from "./attach-secret";

export const SECRET_GUARD_FLAG = "composer-secret-guard";

/** The button that was held: "Send anyway" does what that press would have done. A plain send is `undefined`. */
export type HeldPress = "queue" | "steer" | undefined;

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
    // The draft is looked at only once a paste or a send has found something, so a plain draft is never scanned as it is typed.
    // It stops being looked at once what was found is gone (removed, or the draft emptied).
    const [isWatching, setIsWatching] = useState(false);
    const noted = useRef<{ draft: string; press: HeldPress } | null>(null);
    const hasFoundSecret = useRef(false);
    const watched = useDeferredValue(text);
    const spans = useMemo(() => (isEnabled && isWatching && watched.length <= MAX_PROMPT_CHARS ? secretSpans(watched) : []), [isEnabled, isWatching, watched]);

    // An edit makes a new draft: what was noted about the old one no longer holds.
    useEffect(() => {
        if (noted.current?.draft !== text) {
            noted.current = null;
        }
    }, [text]);

    useEffect(() => {
        if (spans.length > 0) {
            hasFoundSecret.current = true;
        } else if (isWatching && (text === "" || (hasFoundSecret.current && watched === text))) {
            hasFoundSecret.current = false;
            setIsWatching(false);
        }
    }, [isWatching, spans, text, watched]);

    /** True when `draft` must not go out yet: it looks like a secret and the person has not been told about this draft. */
    const holdsSend = useCallback(
        (draft: string, press?: HeldPress): boolean => {
            if (!isEnabled || noted.current?.draft === draft || secretSpans(draft).length === 0) {
                return false;
            }

            noted.current = { draft, press };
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

    /** Marks `draft` as the person's choice to send as it is, and returns the press that was held for it. */
    const allow = useCallback((draft: string): HeldPress => {
        const press = noted.current?.draft === draft ? noted.current.press : undefined;

        noted.current = { draft, press };

        return press;
    }, []);

    // Read again from the draft as it is now: the watched copy can be a keystroke behind.
    const remove = useCallback((): void => {
        setText(removeSecretSpans(text, secretSpans(text)));
    }, [setText, text]);

    // Read from the draft as it is now, like `remove`: the text the attach dialog starts with (the person confirms or edits it there).
    const flaggedText = useCallback((): string => {
        const [span] = secretSpans(text);

        return span === undefined ? "" : offeredSecret(text.slice(span.start, span.end), containsSecret);
    }, [text]);

    return { allow, flaggedText, hasSecret: spans.length > 0, holdsSend, notePaste, remove };
};
