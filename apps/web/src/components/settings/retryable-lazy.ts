import type { ComponentType, LazyExoticComponent } from "react";
import { lazy } from "react";

/**
 * A lazy component per attempt. React keeps a rejected lazy component rejected, so a boundary's retry cannot reload a failed chunk
 * through the same one; each attempt number gets its own component, and its import runs again. The same attempt returns the same
 * component, so a render never swaps it out.
 */
const retryableLazy = <Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>) => {
    const byAttempt = new Map<number, LazyExoticComponent<ComponentType<Props>>>();

    return (attempt: number): LazyExoticComponent<ComponentType<Props>> => {
        let component = byAttempt.get(attempt);

        if (component === undefined) {
            component = lazy(load);
            byAttempt.set(attempt, component);
        }

        return component;
    };
};

export default retryableLazy;
