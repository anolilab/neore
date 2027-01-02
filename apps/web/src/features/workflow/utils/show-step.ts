/**
 * "Show step" on the notice above the canvas asks the canvas, which is the only place that can move its view, to bring a step into it. The
 * notice is outside the canvas's provider, so the two meet here.
 */
const listeners = new Set<(id: string) => void>();

export const requestShowStep = (id: string): void => {
    for (const listener of listeners) {
        listener(id);
    }
};

/** Runs `listener` for each request until the returned function is called. */
export const onShowStep = (listener: (id: string) => void): (() => void) => {
    listeners.add(listener);

    return () => listeners.delete(listener);
};
