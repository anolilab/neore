/**
 * One sign-in while it runs and after: the snapshot the window reads, and what ends it early. The link and the agent's words are
 * in the snapshot only while it waits, and nothing here logs them.
 */
import type { SignInStatus } from "./sign-in";
import type { SignInLink } from "./sign-in-link";

export type AttemptState = "cancelled" | "failed" | "signed_in" | "starting" | "waiting";

/** One sign-in, as the window sees it. The link and the agent's words exist only while it waits. */
export interface SignInAttempt {
    agentKey: string;
    /** Why it failed, in words that name no link. */
    error?: string;
    /** Where the person goes to finish. Only in `waiting`. */
    link?: SignInLink;
    /** The agent's words beside the link, capped; for a device flow, the code the provider's page asks for. Only in `waiting`. */
    message?: string;
    methodId: string;
    methodName: string;
    state: AttemptState;
    /** The check that decided `signed_in`. */
    status?: SignInStatus;
    /** The agent's own login command runs in a terminal window of this app, and the person finishes there. Only while it waits. */
    terminal?: boolean;
}

/** How long an agent that was refused a link has to end its own login before it is stopped. */
const REFUSED_GRACE_MS = 2000;

const keepText = (text: string): string => text;

export class Attempt {
    /** Why the attempt ended early, if it did. */
    public ended?: "cancelled" | "deadline" | "refused";

    public snapshot: SignInAttempt;

    private readonly abort = new AbortController();

    private mask: (text: string) => string = keepText;

    private over = false;

    private timers: ReturnType<typeof setTimeout>[] = [];

    public constructor(
        agentKey: string,
        methodId: string,
        private readonly onChange: () => void,
    ) {
        this.snapshot = { agentKey, methodId, methodName: "", state: "starting" };
    }

    /** The agent's masking of the user's secret values, once the agent runs: its words are shown through it. */
    public maskWith(mask: (text: string) => string): void {
        this.mask = mask;
    }

    public masked(text: string): string {
        return this.mask(text);
    }

    public get running(): boolean {
        return !this.over;
    }

    public get signal(): AbortSignal {
        return this.abort.signal;
    }

    /** Gives up after `ms`: the person has that long to finish in the browser. */
    public armDeadline(ms: number): void {
        this.timers.push(setTimeout(() => this.stop("deadline"), ms));
    }

    public update(change: Partial<SignInAttempt>): void {
        this.snapshot = { ...this.snapshot, ...change };
        this.onChange();
    }

    /** Settles the attempt. The link and the agent's words are for the wait only, so they go with it. */
    public finish(state: AttemptState, change: Partial<SignInAttempt> = {}): void {
        for (const timer of this.timers) {
            clearTimeout(timer);
        }

        this.timers = [];
        this.over = true;

        const settled: SignInAttempt = { ...this.snapshot, ...change, state };

        delete settled.link;
        delete settled.message;
        delete settled.terminal;
        this.snapshot = settled;
        this.onChange();
    }

    /** Stops the attempt's agent: the connection closes and its process group ends, so a helper it started cannot finish the login. */
    public stop(reason: "cancelled" | "deadline"): void {
        // A refused attempt is waiting out its grace: a cancel or the deadline ends it at once.
        if (this.ended !== undefined && this.ended !== "refused") {
            return;
        }

        this.ended = reason;
        this.abort.abort();
    }

    /** The agent was refused its link and declined: it ends its own login, and one that carries on anyway is stopped after a moment. */
    public refuse(): void {
        this.ended = "refused";
        this.timers.push(setTimeout(() => this.abort.abort(), REFUSED_GRACE_MS));
    }
}
