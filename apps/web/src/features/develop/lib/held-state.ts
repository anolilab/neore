import type { Dispatch, SetStateAction } from "react";
import { useState } from "react";

/** A state value and its setter, owned by a parent that outlives the component that shows it. */
export type Held<T> = readonly [T, Dispatch<SetStateAction<T>>];

/** The component's own state, or the parent's when it holds one: text typed in a component the page replaces for a while is kept above it. */
export const useHeldState = <T>(initial: T, held?: Held<T>): Held<T> => {
    const own = useState(initial);

    return held ?? own;
};
