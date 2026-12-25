/**
 * The sign-in calls another device sends (`acp_auth_status`, `acp_auth_start`, `acp_auth_step`), answered from this computer's
 * `AgentSignIn`. The core has already judged the call (the person's switch, an approved agent, a method on the allowlist,
 * `packages/device-core/src/acp_auth.rs`); this carries it out and gives back the one closed document the core signs.
 *
 * What leaves here is a state, an attempt id, a revision, the method's name, the `https` link the agent asked to show and the agent's
 * capped words beside it (a device flow's code, relayed whole and never read), and a fixed reason word. No error text of the agent's, no
 * output and no login of any kind is in it: a refusal is one of the tokens below. The link and the words are the document of a waiting
 * attempt only and are never written anywhere here; the receipt log holds none (the answer is held in memory until it is signed).
 * Nothing here opens a link: the person opens it on their own device.
 */
import { CannotSignOutError } from "./cannot-sign-out";
import type { AcpCommand } from "./commands";
import type { AgentSignIn, SignInAttempt, SignInStatus } from "./sign-in";

export type AuthCommand = Extract<AcpCommand, { kind: "authStart" | "authStatus" | "authStep" }>;

/** The words a call is refused with here; the backend and the web match them. */
const AUTH_REFUSALS = {
    busy: "sign_in_busy",
    cannotSignOut: "cannot_sign_out",
    failed: "sign_in_failed",
    gone: "no_such_attempt",
} as const;

/** A wait answers within this: the backend's claim lease is 30 s, and the answer must be signed and carried back inside it. */
const AUTH_WAIT_MS = 20_000;

/** How long a start waits for its first state beyond "starting" (the link, or an end) before it answers with where it is. */
const START_WAIT_MS = 20_000;

/** A status or a sign-out answers within this: the backend takes a result only inside its 30 s claim lease, and a late one is lost. */
const LEASE_MS = 25_000;

/** A cancel gives the agent this long to end before it answers with where the attempt is. */
const CANCEL_WAIT_MS = 5000;

const MAX_NAME_CHARS = 80;
const METHOD_ID = /^[\u{21}-\u{7E}]{1,128}$/u;
const MAX_METHODS = 8;

/** With the `u` flag a surrogate that has no partner is matched alone; a pair is one character and is not. */
const UNMATCHED_SURROGATE = /[\uD800-\uDFFF]/gu;

// eslint-disable-next-line no-control-regex -- control characters are what is being removed
const CONTROL = /[\u{0}-\u{1F}\u{7F}-\u{9F}]/gu;

/** Whole characters only: an unmatched surrogate (a cut an earlier step made) becomes U+FFFD, and the cut falls between code points, since the core refuses an unmatched one. */
const clean = (text: string): string => [...text.replaceAll(UNMATCHED_SURROGATE, "\u{FFFD}").replaceAll(CONTROL, " ").trim()].slice(0, MAX_NAME_CHARS).join("");

/** What the agent says about its account, as the core signs it. A method whose id or name the core would refuse is left out. */
export const statusDocument = (status: SignInStatus): string => {
    const methods = status.methods
        .filter((method) => METHOD_ID.test(method.id) && clean(method.name) !== "")
        .slice(0, MAX_METHODS)
        .map((method) => {
            return { id: method.id, kind: method.kind, name: clean(method.name), remote: method.remote === true };
        });

    return JSON.stringify({ canSignOut: status.canSignOut, kind: "status", methods, state: status.state });
};

/** One attempt as it stands. The link and the agent's words are in it only while it waits, as the core requires. */
export const attemptDocument = (attempt: SignInAttempt): string => {
    const waiting = attempt.state === "waiting" && attempt.link !== undefined;
    const words = waiting ? (attempt.message ?? "") : "";

    return JSON.stringify({
        attemptId: attempt.id,
        kind: "attempt",
        ...(waiting && { link: attempt.link?.url }),
        ...(words !== "" && { message: words }),
        methodName: clean(attempt.methodName),
        ...(attempt.reason !== undefined && attempt.state !== "signed_in" && { reason: attempt.reason }),
        revision: attempt.revision,
        state: attempt.state,
    });
};

const refuse = (token: string): never => {
    throw new Error(token);
};

/** `work`, or a refusal when it takes longer than the lease; the work itself carries on, and the person asks again. */
const withinLease = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(AUTH_REFUSALS.failed)), LEASE_MS);
    });

    try {
        return await Promise.race([work, late]);
    } finally {
        clearTimeout(timer);
    }
};

export class RemoteAuth {
    public constructor(private readonly signIn: () => AgentSignIn) {}

    /** The closed document the core signs for the call, or a refusal word thrown as an `Error`. */
    public async answer(command: AuthCommand): Promise<string> {
        switch (command.kind) {
            case "authStart": {
                return await this.start(command.agentKey, command.methodId);
            }

            case "authStatus": {
                return await this.status(command.agentKey);
            }

            default: {
                return await this.step(command);
            }
        }
    }

    /** The agent's state; while a sign-in another device started runs, that sign-in (a second process would share its login). */
    private async status(agentKey: string): Promise<string> {
        const signIn = this.signIn();
        const running = signIn.attemptsNow().find((attempt) => attempt.agentKey === agentKey && ["starting", "waiting"].includes(attempt.state));

        if (running !== undefined) {
            // A sign-in started on this computer is not handed to another device, link and words included.
            return running.remote === true ? attemptDocument(running) : refuse(AUTH_REFUSALS.busy);
        }

        try {
            return statusDocument(await withinLease(signIn.status(agentKey)));
        } catch {
            return refuse(AUTH_REFUSALS.failed);
        }
    }

    private async start(agentKey: string, methodId: string): Promise<string> {
        const signIn = this.signIn();
        let attempt: SignInAttempt;

        try {
            attempt = signIn.start(agentKey, methodId, { remote: true });
        } catch {
            return refuse(AUTH_REFUSALS.busy);
        }

        // The agent's first word beyond "starting": the link, or an end. Anything later is for the waits that follow.
        return attemptDocument(await this.firstWord(agentKey, attempt, Date.now() + START_WAIT_MS));
    }

    private async firstWord(agentKey: string, attempt: SignInAttempt, end: number): Promise<SignInAttempt> {
        if (attempt.state !== "starting" || Date.now() >= end) {
            return attempt;
        }

        const next = await this.signIn().changedSince(agentKey, attempt.id, attempt.revision, end - Date.now());

        return next === undefined ? attempt : await this.firstWord(agentKey, next, end);
    }

    private async step(command: Extract<AuthCommand, { kind: "authStep" }>): Promise<string> {
        const signIn = this.signIn();
        const { agentKey } = command;

        if (command.action === "sign_out") {
            try {
                return statusDocument(await withinLease(signIn.signOut(agentKey)));
            } catch (error) {
                return refuse(error instanceof CannotSignOutError ? AUTH_REFUSALS.cannotSignOut : AUTH_REFUSALS.failed);
            }
        }

        const attempt = command.attemptId === undefined ? undefined : signIn.attemptOf(agentKey, command.attemptId);

        if (attempt === undefined) {
            return refuse(AUTH_REFUSALS.gone);
        }

        if (command.action === "cancel") {
            signIn.cancel(agentKey);

            const ended = await signIn.changedSince(agentKey, attempt.id, attempt.revision, CANCEL_WAIT_MS);

            return attemptDocument(ended ?? attempt);
        }

        const next = await signIn.changedSince(agentKey, attempt.id, command.seen, AUTH_WAIT_MS);

        return next === undefined ? refuse(AUTH_REFUSALS.gone) : attemptDocument(next);
    }
}
