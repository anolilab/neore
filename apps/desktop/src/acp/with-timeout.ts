/**
 * Hands the answer of a request that outlived its timeout to `onLate`, once `isExpired` says the timeout has passed. Nothing waits
 * for it: the caller has already been answered.
 */
const deliverLate = <Value>(promise: Promise<Value>, isExpired: () => boolean, onLate: (value: Value) => void): void => {
    // Fire and forget: nothing awaits the late answer, and the caller has already been answered.
    /* eslint-disable unicorn/prefer-await */
    promise
        .then((value) => isExpired() ? onLate(value) : undefined)
        .catch(() => {});
    /* eslint-enable unicorn/prefer-await */
};

export const withTimeout = async <Value>(promise: Promise<Value>, ms: number, message: string, onLate?: (value: Value) => void): Promise<Value> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;

    // The timeout does not cancel the request: an answer that arrives after it is handed to `onLate`, not dropped.
    if (onLate !== undefined) {
        deliverLate(promise, () => expired, onLate);
    }

    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    expired = true;
                    reject(new Error(message));
                }, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};
