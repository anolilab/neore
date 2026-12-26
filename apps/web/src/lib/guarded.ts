const logFailure = (error: unknown): void => {
    console.error("A background step failed:", error);
};

/**
 * An async function handed to something that calls it and ignores what it returns (a timer, an event listener): a rejection
 * would reach nobody. The wrapper gives it to `onError`, by default the log, so a failed timer is a line in the console
 * instead of an unhandled rejection.
 */
export const guarded =
    <Args extends unknown[]>(handler: (...args: Args) => Promise<unknown>, onError: (error: unknown) => void = logFailure): ((...args: Args) => void) =>
    (...args) => {
        handler(...args).catch(onError);
    };
