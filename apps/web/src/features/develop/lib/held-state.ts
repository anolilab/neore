import type { Dispatch, SetStateAction } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** A state value and its setter, owned by a parent that outlives the component that shows it. */
export type Held<T> = readonly [T, Dispatch<SetStateAction<T>>];

/**
 * The component's own state, or the parent's when it holds one: text typed in a component the page replaces for a while is kept above it.
 * A write the component makes after it is gone (a save that answers late) is dropped when the state is the parent's: the parent's value may be
 * newer text typed in the component that took its place.
 */
export const useHeldState = <T>(initial: T, held?: Held<T>): Held<T> => {
    const own = useState(initial);
    const mounted = useRef(true);
    const write = held?.[1];
    const guarded = useCallback<Dispatch<SetStateAction<T>>>(
        (next) => {
            if (mounted.current) {
                write?.(next);
            }
        },
        [write],
    );

    useLayoutEffect(() => {
        mounted.current = true;

        return () => {
            mounted.current = false;
        };
    }, []);

    return held === undefined ? own : [held[0], guarded];
};
