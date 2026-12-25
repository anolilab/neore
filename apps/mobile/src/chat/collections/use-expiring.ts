import { useCallback, useEffect, useState } from "react";

/** A value that clears itself `ms` after it was last set, or the time it was set with, and not after the screen is gone. */
export const useExpiring = <T>(ms: number): [T | undefined, (value: T | undefined, forMs?: number) => void] => {
    const [{ forMs, value }, setHeld] = useState<{ forMs: number; value: T | undefined }>({ forMs: ms, value: undefined });
    const setValue = useCallback((next: T | undefined, nextMs: number = ms) => setHeld({ forMs: nextMs, value: next }), [ms]);

    useEffect(() => {
        if (value === undefined) {
            return undefined;
        }

        const timer = setTimeout(() => {
            setValue(undefined);
        }, forMs);

        return () => {
            clearTimeout(timer);
        };
    }, [forMs, setValue, value]);

    return [value, setValue];
};
