const logFailure = (error: unknown, ..._args: unknown[]): void => {
    console.error(`[desktop] a handler failed: ${error instanceof Error ? error.message : String(error)}`);
};

/**
 * An async function handed to something that calls it and ignores what it returns (a timer, an event emitter, an HTTP server): a
 * rejection would reach nobody, and in the main process it is an unhandled rejection. The wrapper hands it to `onError` with
 * the arguments of the call, so the caller can close what the failed call was serving; by default it is only logged.
 */
export const guarded =
    <Args extends unknown[]>(handler: (...args: Args) => Promise<unknown>, onError: (error: unknown, ...args: Args) => void = logFailure): ((...args: Args) => void) =>
    (...args) => {
        // eslint-disable-next-line unicorn/prefer-await -- the caller ignores what comes back, so nothing here can be awaited
        handler(...args).catch((error: unknown) => {
            onError(error, ...args);
        });
    };
