import type { ComponentType, JSX } from "react";
import { lazy, useCallback, useEffect, useState } from "react";

/** How many times a failed load of a shell chunk is retried. */
const SHELL_CHUNK_RETRIES = 3;

/**
 * Runs `load` until it resolves, retrying a rejection 1, 2 and 4 seconds later (`baseDelay` doubles), and rejects with
 * the last error. For a `lazy()` factory: React caches a rejected factory, so the retries must happen inside it.
 */
export const retryChunk = async <T,>(load: () => Promise<T>, retries = SHELL_CHUNK_RETRIES, baseDelay = 1000): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await load();
        } catch (error) {
            if (attempt >= retries) {
                throw error;
            }

            await new Promise<void>((resolve) => {
                setTimeout(resolve, baseDelay * 2 ** attempt);
            });
        }
    }
};

type Reload = { reload: () => void };

/** What a chunk that never loaded renders: nothing, until the window is back online, when it asks for a new load. */
const WaitForOnline = ({ reload }: Reload): null => {
    useEffect(() => {
        globalThis.addEventListener("online", reload, { once: true });

        return () => {
            globalThis.removeEventListener("online", reload);
        };
    }, [reload]);

    return null;
};

// The chunk's own props travel in one, so none of them can collide with `reload`.
type ChunkProps<P> = Reload & { props: P };

/** One chunk for every mount of it: it loads once, and a reload from one mount serves the next. */
interface SharedChunk<P> {
    get: () => ComponentType<ChunkProps<P>>;
    /** Starts a new load and returns its component. */
    renew: () => ComponentType<ChunkProps<P>>;
}

/**
 * At module level, with what it shares handed in: the React Compiler moves a callback that uses only a variable of an
 * enclosing factory out of that factory, where the variable is not defined.
 */
const ShellChunk = <P extends object>({ props, shared }: { props: P; shared: SharedChunk<P> }): JSX.Element => {
    const [Chunk, setChunk] = useState(() => shared.get());
    const reload = useCallback((): void => {
        const next = shared.renew();

        setChunk(() => next);
    }, [shared]);

    return <Chunk props={props} reload={reload} />;
};

/**
 * `lazy()` for a shell chunk: a failed load is retried, and a chunk that never loads renders nothing, so the app runs
 * without it rather than falling to the root error boundary. No error boundary needed: the factory never rejects.
 * React caches a lazy component's result, so the next `online` event swaps in a fresh `lazy()` that loads again.
 * The loaded component gets the props the chunk is rendered with.
 */
export const lazyShellChunk = <P extends object = object>(
    load: () => Promise<{ default: ComponentType<P> }>,
    retries?: number,
    baseDelay?: number,
): ComponentType<P> => {
    const attempt = (): ComponentType<ChunkProps<P>> =>
        lazy(
            async (): Promise<{ default: ComponentType<ChunkProps<P>> }> =>
                await retryChunk(load, retries, baseDelay)
                    // The loaded chunk never sees `reload`: it is only for `WaitForOnline`.
                    .then(({ default: Loaded }) => {
                        return { default: ({ props }: ChunkProps<P>): JSX.Element => <Loaded {...props} /> };
                    })
                    .catch(() => {
                        return { default: WaitForOnline };
                    }),
        );
    let current = attempt();
    const shared: SharedChunk<P> = {
        get: () => current,
        renew: () => {
            current = attempt();

            return current;
        },
    };

    return (props: P): JSX.Element => <ShellChunk props={props} shared={shared} />;
};
