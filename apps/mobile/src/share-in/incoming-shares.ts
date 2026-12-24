import type { LocalFile } from "@/chat/attachments/file-rules";

/** What one share brings to a new chat. */
export interface SharedContent {
    /** The app's own copies: whoever ends up with the share deletes them. */
    files: ReadonlyArray<LocalFile>;
    text: string;
}

/** What another app shared, waiting for its new chat. In memory only: it ends with the app. */
interface Share extends SharedContent {
    /** The account signed in when it arrived; `undefined` when nobody was, so whoever signs in next takes it. */
    account: string | undefined;
    id: string;
    isOpened: boolean;
}

export interface IncomingShares {
    /** Drops a share: its new chat has taken it, its files included. */
    drop: (id: string) => void;
    /** Nobody is signed in now: what an account took, or had opened, goes with it. A share nobody has taken yet stays. */
    endAccount: () => void;
    /** The ids of the shares this account opens now, each once. A share another account took is dropped. */
    open: (account: string) => string[];
    /** A share that was opened; `undefined` for any other id, so a link cannot name one that waits. */
    read: (id: string) => SharedContent | undefined;

    /**
     * Starts taking a share for the account signed in now. The returned call holds it until an account can open it; if that account
     * signed out while the files were copied, it goes instead.
     */
    receive: (account: string | undefined) => (content: SharedContent) => void;
    subscribe: (listener: () => void) => () => void;
    /** Whether a share waits to be opened. */
    waits: () => boolean;
}

/** `discard` deletes the copy of a file whose share nobody will open any more. */
export const createIncomingShares = (discard: (uri: string) => void): IncomingShares => {
    let shares: ReadonlyArray<Share> = [];
    let counter = 0;
    /** Counts the sign-outs, so a share knows whether one came while its files were copied. */
    let session = 0;
    const listeners = new Set<() => void>();
    const write = (next: ReadonlyArray<Share>): void => {
        shares = next;

        for (const listener of listeners) {
            listener();
        }
    };
    const discardAll = (files: SharedContent["files"]): void => {
        for (const { uri } of files) {
            discard(uri);
        }
    };
    /** The shares that stay; the files of the others are deleted. */
    const keep = (isKept: (share: Share) => boolean): Share[] => {
        for (const share of shares) {
            if (!isKept(share)) {
                discardAll(share.files);
            }
        }

        return shares.filter((share) => isKept(share));
    };

    return {
        drop: (id) => {
            write(shares.filter((share) => share.id !== id));
        },
        endAccount: () => {
            session += 1;
            write(keep((share) => share.account === undefined && !share.isOpened));
        },
        open: (account) => {
            const mine = keep((share) => share.account === undefined || share.account === account);
            const ids = mine.filter((share) => !share.isOpened).map((share) => share.id);

            write(mine.map((share) => {
                return { ...share, account, isOpened: true };
            }));

            return ids;
        },
        read: (id) => shares.find((share) => share.id === id && share.isOpened),
        receive: (account) => {
            const startedIn = session;

            return (content) => {
                if (account !== undefined && startedIn !== session) {
                    discardAll(content.files);

                    return;
                }

                counter += 1;
                write([...shares, { ...content, account, id: `share-${String(counter)}`, isOpened: false }]);
            };
        },
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        waits: () => shares.some((share) => !share.isOpened),
    };
};
