import { useEffect, useState } from "react";

/** A value that clears itself `ms` after it was last set, and not after the screen is gone. */
export const useExpiring = <T>(ms: number): [T | undefined, (value: T | undefined) => void] => {
    const [value, setValue] = useState<T | undefined>();

    useEffect(() => {
        if (value === undefined) {
            return undefined;
        }

        const timer = setTimeout(() => {
            setValue(undefined);
        }, ms);

        return () => {
            clearTimeout(timer);
        };
    }, [ms, value]);

    return [value, setValue];
};
