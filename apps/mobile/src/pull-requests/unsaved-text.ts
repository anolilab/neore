/**
 * Text typed on the pull request screens that the server does not hold yet, by account, pull request and box. It outlives the screen, so
 * leaving with a gesture or a save that fails loses nothing: the box shows it again. In memory only, and emptied on sign-out.
 */
export const createUnsavedText = () => {
    const texts = new Map<string, string>();

    return {
        clear: (): void => texts.clear(),
        /** Forgets a text once it is saved, unless the box holds another one by then. */
        forget: (key: string, saved: string): void => {
            if (texts.get(key) === saved) {
                texts.delete(key);
            }
        },
        get: (key: string): string | undefined => texts.get(key),
        set: (key: string, text: string | undefined): void => {
            if (text === undefined) {
                texts.delete(key);
            } else {
                texts.set(key, text);
            }
        },
    };
};

export const unsavedText = createUnsavedText();
