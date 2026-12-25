/**
 * Who may use a server next. A GPU answers a few requests at a time; what is sent beyond that waits inside the server, first come
 * first served, so a long agent run would hold up a person's chat. Here the person's chat goes first, then coding agents, then
 * small background jobs, and a request that has waited long moves up so none waits for ever.
 */
import { QueueFullError, WaitExpiredError } from "./refusals";

export type Priority = "agent" | "background" | "chat";

const RANK: Readonly<Record<Priority, number>> = { agent: 1, background: 2, chat: 0 };

export const MAX_WAITING = 64;
/** How long a request waits before it counts as one rank higher. */
export const AGING_MS = 30_000;
/** The longest a request waits for its turn, or for its server to come back. */
export const WAIT_BOUND_MS = 10 * 60_000;

interface Waiting {
    arrivedAt: number;
    enter: () => void;
    order: number;
    priority: Priority;
    /** Tells the request its place, from 1, whenever it changes. */
    tell: (position: number) => void;
    toldPosition?: number;
}

export interface EnterOptions {
    onPosition?: (position: number) => void;
    priority: Priority;
    signal?: AbortSignal;
    /** How long this request may still wait. */
    waitMs?: number;
}

/** Gives the place back. Safe to call twice. */
export type Leave = () => void;

export class ServerQueue {
    #active = 0;

    #limit: number;

    readonly #now: () => number;

    #order = 0;

    #waiting: Waiting[] = [];

    public constructor(limit: number, now: () => number = Date.now) {
        this.#limit = limit;
        this.#now = now;
    }

    public get active(): number {
        return this.#active;
    }

    public get waiting(): number {
        return this.#waiting.length;
    }

    /** How many requests the server gets at once. Raising it lets waiting ones in; lowering it cuts off none that run. */
    public setLimit(limit: number): void {
        this.#limit = limit;
        this.#advance();
    }

    /** Resolves when it is the request's turn. Rejects when the line is full, the wait is over, or the caller gives up. */
    public async enter({ onPosition = () => undefined, priority, signal, waitMs = WAIT_BOUND_MS }: EnterOptions): Promise<Leave> {
        signal?.throwIfAborted();

        // Only an empty line is skipped: a free place while others wait is theirs.
        if (this.#active < this.#limit && this.#waiting.length === 0) {
            return this.#take();
        }

        if (this.#waiting.length >= MAX_WAITING) {
            throw new QueueFullError(MAX_WAITING);
        }

        return await new Promise<Leave>((resolve, reject) => {
            const entry: Waiting = { arrivedAt: this.#now(), enter: () => undefined, order: this.#order, priority, tell: onPosition };
            const giveUp = (error: unknown): void => {
                clearTimeout(timer);
                this.#waiting = this.#waiting.filter((other) => other !== entry);
                this.#tellPositions();
                // eslint-disable-next-line prefer-promise-reject-errors -- an abort's own reason, or the error made above
                reject(error as Error);
            };
            const onAbort = (): void => {
                giveUp(signal?.reason);
            };
            const timer = setTimeout(giveUp, waitMs, new WaitExpiredError());

            this.#order += 1;
            entry.enter = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                resolve(this.#take());
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            this.#waiting.push(entry);
            this.#advance();
        });
    }

    #take(): Leave {
        let hasLeft = false;

        this.#active += 1;

        return () => {
            if (hasLeft) {
                return;
            }

            hasLeft = true;
            this.#active -= 1;
            this.#advance();
        };
    }

    #advance(): void {
        this.#sort();

        while (this.#active < this.#limit) {
            const next = this.#waiting.shift();

            if (next === undefined) {
                break;
            }

            next.enter();
        }

        this.#tellPositions();
    }

    #sort(): void {
        const now = this.#now();
        const rank = ({ arrivedAt, priority }: Waiting): number => Math.max(0, RANK[priority] - Math.floor((now - arrivedAt) / AGING_MS));

        this.#waiting = this.#waiting.toSorted((a, b) => rank(a) - rank(b) || a.order - b.order);
    }

    #tellPositions(): void {
        for (const [index, entry] of this.#waiting.entries()) {
            const position = index + 1;

            if (entry.toldPosition !== position) {
                entry.toldPosition = position;
                entry.tell(position);
            }
        }
    }
}
