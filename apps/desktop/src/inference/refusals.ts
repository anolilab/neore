/* eslint-disable max-classes-per-file -- one small error for each way a request gets no turn */
/** Why a request never reached a server from here. */
export class QueueFullError extends Error {
    public constructor(waiting: number) {
        super(`${String(waiting)} requests are waiting for this server already`);
        this.name = "QueueFullError";
    }
}

export class WaitExpiredError extends Error {
    /** The server itself was away the whole time, rather than busy. */
    public readonly isServerDown: boolean;

    public constructor(message = "the server had no free place in time", isServerDown = false) {
        super(message);
        this.name = "WaitExpiredError";
        this.isServerDown = isServerDown;
    }
}

/** The server is gone from the list, or the feature was turned off. */
export class NoServerError extends Error {
    public constructor() {
        super("that server is not registered on this computer any more");
        this.name = "NoServerError";
    }
}
