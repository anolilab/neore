/**
 * What a person sees of a coding agent's sign-in on a paired computer, without the words: which rows and buttons apply to an agent and its latest
 * attempt, whether the computer takes a sign-in from another device at all, and which fixed codes the backend and the computer answer with. The web
 * and the phone each word these in their own language and draw them in their own widgets.
 *
 * What this never does: read, relay or store a login code or a token. The link and the agent's own words are only passed through, whole, from the
 * live attempt to the screen.
 */

/** `error.data.code` of the refusals `devices/auth.ts` makes (`AGENT_SIGN_IN_REFUSALS`). */
export const AGENT_SIGN_IN_REFUSAL_CODES = [
    "AGENT_UNCHECKED",
    "DEVICE_BUSY",
    "DEVICE_OFFLINE",
    "DEVICE_OUTDATED",
    "METHOD_NOT_REMOTE",
    "SIGN_IN_OFF",
    "SIGN_IN_RUNNING",
] as const;

export type AgentSignInRefusalCode = (typeof AGENT_SIGN_IN_REFUSAL_CODES)[number];

/** The code a refused sign-in call carries; nothing for any other error (a lost connection, a code this version does not know). */
export const agentSignInRefusalCode = (error: unknown): AgentSignInRefusalCode | undefined => {
    const code = ((typeof error === "object" && error !== null ? error : {}) as { data?: { code?: unknown } }).data?.code;

    return AGENT_SIGN_IN_REFUSAL_CODES.find((known) => known === code);
};

/** Why a sign-in ended, the fixed words the computer and the backend give (never text the agent wrote). */
export const AGENT_SIGN_IN_END_REASONS = [
    "agent_error",
    "busy",
    "cancelled",
    "cannot_sign_out",
    "failed",
    "gone",
    "link_refused",
    "no_link",
    "not_remote",
    "not_signed_in",
    "switched_off",
    "timed_out",
    "unreachable",
    "unreadable",
] as const;

export type AgentSignInEndReason = (typeof AGENT_SIGN_IN_END_REASONS)[number];

/** A reason word this version knows; any other (or none) reads as a plain failure, so the caller falls back to its own "failed" sentence. */
export const agentSignInEndReason = (reason: string | undefined): AgentSignInEndReason | undefined =>
    AGENT_SIGN_IN_END_REASONS.find((known) => known === reason);

/** Whether the computer takes a sign-in from another device, and what is missing when it does not; nothing until the computer has answered. */
export type SignInUnavailableReason = "no_methods" | "no_switch" | "update";

export const signInAvailability = (
    data: { remoteAllowed?: boolean; updateRequired: boolean } | null | undefined,
): "available" | Exclude<SignInUnavailableReason, "no_methods"> | undefined => {
    if (data === undefined || data === null) {
        return undefined;
    }

    if (data.updateRequired) {
        return "update";
    }

    return data.remoteAllowed === true ? "available" : "no_switch";
};

/** The host of a link and the link itself, only for a plain `https` address; anything else is not offered as a link. */
export const safeSignInLink = (raw: string): { host: string; href: string } | undefined => {
    try {
        const url = new URL(raw);

        return url.protocol === "https:" && url.username === "" && url.password === "" ? { host: url.hostname, href: url.href } : undefined;
    } catch {
        return undefined;
    }
};

export interface SignInMethodView {
    id: string;
    kind: "agent" | "terminal";
    name: string;
    /** Another device may start it: the computer knows the agent sends a link for it. */
    remote: boolean;
}

export interface SignInAgentView {
    agentKey: string;
    canSignOut: boolean;
    checkedAt?: number;
    methods: ReadonlyArray<SignInMethodView>;
    state?: "signed_in" | "signed_out" | "unknown";
}

export interface SignInAttemptView {
    /** Empty while the start's answer has not named the attempt yet: there is nothing to cancel until it does. */
    attemptId?: string;
    error?: string;
    link?: string;
    message?: string;
    state: "cancelled" | "failed" | "signed_in" | "starting" | "waiting";
}

/** Why an agent's row has no (working) sign-in button, known from the status data alone. */
export type SignInRowHint = "offline" | "other_running" | "unchecked";

export interface SignInAgentRow {
    /** The attempt ended without a sign-in: why, as a fixed word (`agentSignInEndReason` knows it, or the caller says "failed"). */
    ended: { reason: string | undefined } | undefined;
    /** A signed-out agent has no way to start from here: the person finishes on the computer (a terminal login, or nothing known yet to start). */
    finishOnComputer: boolean;
    /** One short reason for a missing or disabled sign-in button; nothing when the row needs none. */
    hint: SignInRowHint | undefined;
    /** The sign-in the page shows: its link (only a plain https address) and the agent's words, only while the attempt waits. */
    pending: { link: { host: string; href: string } | undefined; message: string | undefined; state: "starting" | "waiting" } | undefined;
    showCheck: boolean;
    showSignOut: boolean;
    /** Methods whose sign-in a button starts here. */
    signInMethods: SignInMethodView[];
}

/**
 * Which rows and buttons an agent has. A running sign-in hides the other buttons (only Cancel is left); `inChat` is the chat's own card, which has
 * just found the agent signed out, so a sign-in is offered whatever the stored state says and there is no Sign out. `online` is whether the computer
 * answers now; `otherRunning` is another agent's sign-in on the same computer (one runs at a time, `signInRunningElsewhere`).
 */
export const signInAgentRow = (
    agent: SignInAgentView,
    attempt: SignInAttemptView | undefined,
    { inChat = false, online = true, otherRunning = false }: { inChat?: boolean; online?: boolean; otherRunning?: boolean } = {},
): SignInAgentRow => {
    const running = attempt?.state === "starting" || attempt?.state === "waiting";
    const remoteMethods = agent.methods.filter((method) => method.remote);
    const hasOtherMethods = agent.methods.some((method) => !method.remote);
    const ended = attempt !== undefined && (attempt.state === "failed" || attempt.state === "cancelled") ? { reason: attempt.error } : undefined;
    let pending: SignInAgentRow["pending"];

    if (attempt?.state === "starting") {
        pending = { link: undefined, message: undefined, state: "starting" };
    } else if (attempt?.state === "waiting") {
        pending = { link: attempt.link === undefined ? undefined : safeSignInLink(attempt.link), message: attempt.message, state: "waiting" };
    }

    const offersSignIn = inChat || agent.state !== "signed_in";
    const signInMethods = !running && offersSignIn ? remoteMethods : [];
    let hint: SignInRowHint | undefined;

    if (!running) {
        if (!online) {
            hint = "offline";
        } else if (otherRunning && signInMethods.length > 0) {
            hint = "other_running";
        } else if (agent.checkedAt === undefined && agent.methods.length === 0 && offersSignIn) {
            hint = "unchecked";
        }
    }

    return {
        ended,
        finishOnComputer: !running && agent.state === "signed_out" && (remoteMethods.length === 0 || hasOtherMethods),
        hint,
        pending,
        showCheck: !running,
        showSignOut: !running && !inChat && agent.state === "signed_in" && agent.canSignOut,
        signInMethods,
    };
};

/** Whether another agent's sign-in is running on the computer: the computer runs one at a time, so a start here would be refused. */
export const signInRunningElsewhere = (
    attempts: ReadonlyArray<{ agentKey: string; deadline: number; state: string }>,
    agentKey: string,
    now: number,
): boolean => attempts.some((other) => other.agentKey !== agentKey && (other.state === "starting" || other.state === "waiting") && other.deadline > now);
