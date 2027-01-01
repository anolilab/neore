import { createContext } from "react";

/** The hunks the person opened by hand, by file and by the part that opened each, so that what hangs off a hunk's lines is drawn in one part only. */
export const createPartOpens = () => {
    const byFile = new Map<string, ReadonlyMap<number, number>>();
    const listeners = new Set<() => void>();
    const none: ReadonlyMap<number, number> = new Map();

    return {
        /** Hunk to part; the same object until a hunk of this file is opened. */
        of: (file: string): ReadonlyMap<number, number> => byFile.get(file) ?? none,
        open: (file: string, hunk: number, part: number): void => {
            if (byFile.get(file)?.has(hunk) === true) {
                return;
            }

            byFile.set(file, new Map([...(byFile.get(file) ?? none), [hunk, part]]));

            for (const listener of listeners) {
                listener();
            }
        },
        subscribe: (listener: () => void): (() => void) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };
};

export type PartOpens = ReturnType<typeof createPartOpens>;

export const PartOpensContext = createContext<PartOpens | null>(null);
