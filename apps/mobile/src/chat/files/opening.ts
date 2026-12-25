import { useSyncExternalStore } from "react";

import { withFinally } from "@/lib/guarded";

/**
 * One file is opened at a time on the whole phone: a new one takes the folder of the one before away, so a second press while the first still
 * downloads would break it. Every card reads this, and is off meanwhile.
 */
export const createOpening = () => {
    let isOpen = false;
    const listeners = new Set<() => void>();
    const set = (isNowOpen: boolean): void => {
        isOpen = isNowOpen;

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        isOpening: (): boolean => isOpen,
        /** Runs `open`, or nothing and answers `undefined` when another file is being opened. */
        run: async <R>(open: () => Promise<R>): Promise<R | undefined> => {
            if (isOpen) {
                return undefined;
            }

            set(true);

            return await withFinally(open, () => set(false));
        },
        subscribe: (listener: () => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };
};

export const fileOpening = createOpening();

export const useIsOpeningFile = (): boolean => useSyncExternalStore(fileOpening.subscribe, fileOpening.isOpening);
