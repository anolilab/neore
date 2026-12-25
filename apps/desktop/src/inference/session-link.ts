/**
 * One session of a linked coding agent and its server: whether the server can be asked, whether a request waits for it, and why
 * the running turn got no answer.
 */
import type { FailureCause } from "./log";
import { WAIT_BOUND_MS } from "./queue";
import type { InferenceServers } from "./registry";

/** How often a turn that waits for its server asks again. */
const RETRY_MS = 5000;
/** A shorter wait is a request taking its turn, and not worth a word in the chat. */
const TOLD_AFTER_MS = 2000;
const WAIT_MINUTES = String(WAIT_BOUND_MS / 60_000);

const FAILURES: Partial<Record<FailureCause, string>> = {
    dropped: "The linked server broke off before its answer was complete. Nothing was sent again: send your message once more when the server runs.",
    unreachable: `The linked server did not come back within ${WAIT_MINUTES} minutes. Send your message again when it runs, or unlink the agent on your computer.`,
    "wait-expired": `The linked server had no free place within ${WAIT_MINUTES} minutes. Send your message again later.`,
};
const REMOVED = "The server this agent was linked to is no longer in use on your computer. Start a new session.";

/** What a link holds: the server's id and one of its models. */
export interface StoredLink {
    model: string;
    serverId: string;
}

/** What a session of a linked agent knows of its server. */
export interface SessionLink {
    /** The session ended: its address leads nowhere from now on. */
    close: () => void;
    /** Why the server gave no answer in this turn, in words for the chat. */
    readonly failure: string | undefined;
    /** Told when a request of the turn starts to wait for the server, and when it no longer does. */
    listen: (listener: (isWaiting: boolean) => void) => void;
    /** The agent began a turn of its own, which waits for nothing: what failed in the last one is over. */
    ownTurn: () => void;
    /** Resolves once the server can be asked, or with why it cannot. A new turn begins: what failed in the last one is over. */
    ready: (signal: AbortSignal) => Promise<string | undefined>;
}

const sleepFor = async (ms: number, signal: AbortSignal): Promise<void> => {
    await new Promise<void>((resolve) => {
        const finish = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);

        signal.addEventListener("abort", finish, { once: true });
    });
};

export interface LinkedSessionOptions {
    link: StoredLink;
    now?: () => number;
    onClose: () => void;
    servers: InferenceServers;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class LinkedSession implements SessionLink {
    #failure: string | undefined;

    #isTold = false;

    #listener: ((isWaiting: boolean) => void) | undefined;

    readonly #options: LinkedSessionOptions;

    #timer: ReturnType<typeof setTimeout> | undefined;

    /** Which turn runs, counted. A request can end after its turn, and says nothing about the next one. */
    #turn = 0;

    /** Requests of the turn that wait now: an agent may send several at once. */
    #waiting = 0;

    public constructor(options: LinkedSessionOptions) {
        this.#options = options;
    }

    public get failure(): string | undefined {
        return this.#failure;
    }

    public get turn(): number {
        return this.#turn;
    }

    public close(): void {
        clearTimeout(this.#timer);
        this.#listener = undefined;
        this.#options.onClose();
    }

    public ended(cause: FailureCause, turn: number): void {
        const said = FAILURES[cause];

        if (said !== undefined && turn === this.#turn) {
            this.#failure = this.#isServerThere() ? said : REMOVED;
        }
    }

    public listen(listener: (isWaiting: boolean) => void): void {
        this.#listener = listener;
    }

    /** The request that led to the turn began before it, so the turns are not counted on: its failure is still this turn's. */
    public ownTurn(): void {
        this.#failure = undefined;
    }

    public async ready(signal: AbortSignal): Promise<string | undefined> {
        const { now = Date.now, sleep = sleepFor } = this.#options;
        const deadline = now() + WAIT_BOUND_MS;

        this.#failure = undefined;
        this.#turn += 1;

        if (!this.#isServerThere()) {
            return REMOVED;
        }

        if (await this.#isUp()) {
            return undefined;
        }

        this.waits(true);

        try {
            /* eslint-disable no-await-in-loop -- asked again only after a pause */
            while (now() + RETRY_MS < deadline) {
                await sleep(RETRY_MS, signal);

                if (signal.aborted) {
                    return undefined;
                }

                if (!this.#isServerThere()) {
                    return REMOVED;
                }

                if (await this.#isUp()) {
                    return undefined;
                }
            }
            /* eslint-enable no-await-in-loop */

            return FAILURES.unreachable;
        } finally {
            this.waits(false);
        }
    }

    public waits(isWaiting: boolean): void {
        this.#waiting = Math.max(0, this.#waiting + (isWaiting ? 1 : -1));

        if (this.#waiting === 0) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
            this.#tell(false);
        } else {
            this.#timer ??= setTimeout(() => {
                this.#tell(true);
            }, TOLD_AFTER_MS);
        }
    }

    #isServerThere(): boolean {
        const { link, servers } = this.#options;

        return servers.isEnabled && servers.nameOf(link.serverId) !== undefined;
    }

    /** The server, or the one that takes over for it. One that answers with an error is up: the request then says what is wrong. */
    async #isUp(): Promise<boolean> {
        const { link, now = Date.now, servers } = this.#options;

        for (const id of [link.serverId, servers.fallbackOf(link.serverId)]) {
            if (id === undefined) {
                continue;
            }

            const askedAt = now();
            // eslint-disable-next-line no-await-in-loop -- the second is asked only when the first is down
            const last = await servers.probeOf(id);

            if (last && last.state !== "down") {
                return true;
            }

            // An answer from before may be half a minute old.
            if (last && last.checkedAt < askedAt) {
                // eslint-disable-next-line no-await-in-loop -- as above
                await servers.refresh(id);
                // eslint-disable-next-line no-await-in-loop -- as above
                const probe = await servers.probeOf(id);

                if (probe && probe.state !== "down") {
                    return true;
                }
            }
        }

        return false;
    }

    #tell(isWaiting: boolean): void {
        if (isWaiting === this.#isTold) {
            return;
        }

        this.#isTold = isWaiting;
        this.#listener?.(isWaiting);
    }
}
