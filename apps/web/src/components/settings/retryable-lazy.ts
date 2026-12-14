import type { ComponentType, LazyExoticComponent } from "react";
import { lazy } from "react";

/**
 * A lazy component per attempt. React keeps a rejected lazy component rejected, so a boundary's retry cannot reload a failed chunk
 * through the same one; each attempt number gets its own component, and its import runs again. The same attempt returns the same
 * component, so a render never swaps it out.
 *
 * Only the current attempt is kept, and an attempt whose import failed is dropped at once: a modal that opens again starts at attempt
 * zero and must not meet the rejected component of the last time.
 */
const retryableLazy = <Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>) => {
    let current: { attempt: number; component: LazyExoticComponent<ComponentType<Props>> } | undefined;

    return (attempt: number): LazyExoticComponent<ComponentType<Props>> => {
        if (current?.attempt === attempt) {
            return current.component;
        }

        const entry: { attempt: number; component: LazyExoticComponent<ComponentType<Props>> } = {
            attempt,
            component: lazy(async () => {
                try {
                    return await load();
                } catch (error) {
                    if (current === entry) {
                        current = undefined;
                    }

                    throw error;
                }
            }),
        };

        current = entry;

        return entry.component;
    };
};

export default retryableLazy;
