/**
 * Text typed on the pull request screens that the server does not hold yet, by account, pull request and box. It outlives the screen, so
 * leaving with a gesture or a save that fails loses nothing: the box shows it again. In memory only, and emptied on sign-out.
 */
export const createUnsavedText = () => {
    const kept = new Map<string, { text: string; warning?: string }>();

    return {
        clear: (): void => kept.clear(),
        /** Forgets a text once it is saved, unless the box holds another one by then. */
        forget: (key: string, saved: string): void => {
            if (kept.get(key)?.text === saved) {
                kept.delete(key);
            }
        },
        get: (key: string): string | undefined => kept.get(key)?.text,
        set: (key: string, text: string | undefined): void => {
            if (text === undefined) {
                kept.delete(key);
            } else {
                kept.set(key, { text });
            }
        },
        /** Keeps with a text what the person has to know before sending it again. A text that is gone (saved, or signed out) gets none. */
        warn: (key: string, text: string, warning: string): void => {
            if (kept.get(key)?.text === text) {
                kept.set(key, { text, warning });
            }
        },
        warningOf: (key: string): string | undefined => kept.get(key)?.warning,
    };
};

export const unsavedText = createUnsavedText();
