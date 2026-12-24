/** What another app shared, waiting for its new chat. In memory only: it ends with the app. */
interface Share {
    /** The account signed in when it arrived; `undefined` when nobody was, so whoever signs in next takes it. */
    account: string | undefined;
    id: string;
    isOpened: boolean;
    text: string;
}

export interface IncomingShares {
    /** Holds a share until an account can open it. */
    add: (text: string, account: string | undefined) => void;
    /** Drops a share: its new chat has taken it. */
    drop: (id: string) => void;
    /** Nobody is signed in now: what an account took, or had opened, goes with it. A share nobody has taken yet stays. */
    endAccount: () => void;
    /** The ids of the shares this account opens now, each once. A share another account took is dropped. */
    open: (account: string) => string[];
    subscribe: (listener: () => void) => () => void;
    /** The text of a share that was opened; `undefined` for any other id, so a link cannot name one that waits. */
    textOf: (id: string) => string | undefined;
    /** Whether a share waits to be opened. */
    waits: () => boolean;
}

export const createIncomingShares = (): IncomingShares => {
    let shares: ReadonlyArray<Share> = [];
    let counter = 0;
    const listeners = new Set<() => void>();
    const write = (next: ReadonlyArray<Share>): void => {
        shares = next;

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        add: (text, account) => {
            counter += 1;
            write([...shares, { account, id: `share-${String(counter)}`, isOpened: false, text }]);
        },
        drop: (id) => {
            write(shares.filter((share) => share.id !== id));
        },
        endAccount: () => {
            write(shares.filter((share) => share.account === undefined && !share.isOpened));
        },
        open: (account) => {
            const mine = shares.filter((share) => share.account === undefined || share.account === account);
            const ids = mine.filter((share) => !share.isOpened).map((share) => share.id);

            write(mine.map((share) => {
                return { ...share, account, isOpened: true };
            }));

            return ids;
        },
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        textOf: (id) => shares.find((share) => share.id === id && share.isOpened)?.text,
        waits: () => shares.some((share) => !share.isOpened),
    };
};

/** The app's one store: `useShareIn` fills it, and the new chat's screen takes from it. */
export const incomingShares = createIncomingShares();
