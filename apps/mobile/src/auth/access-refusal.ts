import { useSyncExternalStore } from "react";

/**
 * An organization's sign-in rule, as the phone meets it. A refused call asks for a new token at once (`onAccessRefused`), because the
 * server's answer to that is what ends the session and says why; the sign-in screen then shows those words (`useSignedOutNotice`).
 */
const refusalListeners = new Set<() => void>();

export const accessRefused = (): void => {
    for (const listener of refusalListeners) {
        listener();
    }
};

export const onAccessRefused = (listener: () => void): () => void => {
    refusalListeners.add(listener);

    return () => {
        refusalListeners.delete(listener);
    };
};

const notice: { text: string | undefined } = { text: undefined };
const noticeListeners = new Set<() => void>();

/** Why the server ended the session, in its words; `undefined` once the person signs in again. */
export const setSignedOutNotice = (text: string | undefined): void => {
    notice.text = text;

    for (const listener of noticeListeners) {
        listener();
    }
};

export const useSignedOutNotice = (): string | undefined =>
    useSyncExternalStore(
        (listener) => {
            noticeListeners.add(listener);

            return () => {
                noticeListeners.delete(listener);
            };
        },
        () => notice.text,
    );
