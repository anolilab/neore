/**
 * The document a computer signs as the result of a sign-in call (`acp_auth_status`, `acp_auth_start`, `acp_auth_step`), read the way the
 * core wrote it (`packages/device-core/src/acp_auth.rs`): a closed shape. Anything that is not exactly that shape reads as `undefined`, never
 * as a state, so a result this side cannot make sense of changes nothing.
 *
 * The document may hold the link a person opens on their own device and the agent's own capped words beside it (a device flow's code). Both
 * exist only while an attempt waits, and only in the live `agentSignIns` row; this module never stores or logs them.
 */
import { utf8Length } from "./signing";

export type AccountState = "signed_in" | "signed_out" | "unknown";
export type AttemptStateWord = "cancelled" | "failed" | "signed_in" | "starting" | "waiting";

export interface AgentSignInMethod {
    id: string;
    kind: "agent" | "terminal";
    name: string;
    remote: boolean;
}

export interface StatusDocument {
    canSignOut: boolean;
    kind: "status";
    methods: AgentSignInMethod[];
    state: AccountState;
}

export interface AttemptDocument {
    attemptId: string;
    kind: "attempt";
    link?: string;
    message?: string;
    methodName: string;
    reason?: string;
    revision: number;
    state: AttemptStateWord;
}

/** The fixed words an attempt ends with. The core refuses any other; keep in step with `REASONS` in `acp_auth.rs`. */
export const ATTEMPT_REASONS: ReadonlySet<string> = new Set([
    "agent_error",
    "cancelled",
    "link_refused",
    "no_link",
    "not_remote",
    "not_signed_in",
    "timed_out",
]);

const MAX_DOCUMENT_BYTES = 8 * 1024;
const MAX_LINK_BYTES = 2048;
const MAX_MESSAGE_BYTES = 300;
const MAX_METHODS = 8;
const MAX_ID = 128;
const MAX_NAME = 80;
const MAX_REVISION = 1_000_000;

const ACCOUNT_STATES: ReadonlySet<string> = new Set(["signed_in", "signed_out", "unknown"]);
const ATTEMPT_STATES: ReadonlySet<string> = new Set(["cancelled", "failed", "signed_in", "starting", "waiting"]);

// eslint-disable-next-line no-control-regex -- control characters are what is being refused
const CONTROL = /[\u{0}-\u{1F}\u{7F}-\u{9F}]/u;
const WHITESPACE = /\s/u;
const GRAPHIC_ID = /^[\u{21}-\u{7E}]+$/u;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const hasOnly = (record: Record<string, unknown>, allowed: ReadonlyArray<string>): boolean => Object.keys(record).every((key) => allowed.includes(key));

const idOk = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_ID && GRAPHIC_ID.test(value);

const textOk = (value: unknown, max: number): value is string =>
    typeof value === "string" && value.length > 0 && [...value].length <= max && !CONTROL.test(value);

/** A plain `https` address with a host name that has a dot, no user name, no port, no space or control character. */
export const isSignInLink = (value: unknown): value is string => {
    if (typeof value !== "string" || utf8Length(value) > MAX_LINK_BYTES || CONTROL.test(value) || WHITESPACE.test(value)) {
        return false;
    }

    const url = URL.parse(value);

    return (
        url !== null &&
        url.protocol === "https:" &&
        url.username === "" &&
        url.password === "" &&
        url.port === "" &&
        url.hostname.includes(".") &&
        !url.hostname.startsWith("[")
    );
};

const methodOf = (value: unknown): AgentSignInMethod | undefined => {
    if (!isRecord(value) || !hasOnly(value, ["id", "kind", "name", "remote"])) {
        return undefined;
    }

    const { id, kind, name, remote } = value;

    if (!idOk(id) || (kind !== "agent" && kind !== "terminal") || !textOk(name, MAX_NAME) || typeof remote !== "boolean") {
        return undefined;
    }

    return { id, kind, name, remote };
};

const statusOf = (value: Record<string, unknown>): StatusDocument | undefined => {
    const { canSignOut, methods, state } = value;

    if (
        !hasOnly(value, ["canSignOut", "kind", "methods", "state"]) ||
        typeof canSignOut !== "boolean" ||
        typeof state !== "string" ||
        !ACCOUNT_STATES.has(state)
    ) {
        return undefined;
    }

    if (!Array.isArray(methods) || methods.length > MAX_METHODS) {
        return undefined;
    }

    const parsed = (methods as unknown[]).map((method) => methodOf(method));
    const found = parsed.filter((method): method is AgentSignInMethod => method !== undefined);

    if (found.length !== parsed.length || new Set(found.map((method) => method.id)).size !== found.length) {
        return undefined;
    }

    return { canSignOut, kind: "status", methods: found, state: state as AccountState };
};

const attemptOf = (value: Record<string, unknown>): AttemptDocument | undefined => {
    if (!hasOnly(value, ["attemptId", "kind", "link", "message", "methodName", "reason", "revision", "state"])) {
        return undefined;
    }

    const { attemptId, link, message, methodName, reason, revision, state } = value;

    if (
        !idOk(attemptId) ||
        typeof state !== "string" ||
        !ATTEMPT_STATES.has(state) ||
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        revision > MAX_REVISION ||
        typeof methodName !== "string" ||
        (methodName !== "" && !textOk(methodName, MAX_NAME))
    ) {
        return undefined;
    }

    const waiting = state === "waiting";

    // The link and the words beside it belong to a waiting attempt alone, and the words need a link.
    if (link !== undefined && (!waiting || !isSignInLink(link))) {
        return undefined;
    }

    if (
        message !== undefined &&
        (!waiting || link === undefined || typeof message !== "string" || utf8Length(message) > MAX_MESSAGE_BYTES || CONTROL.test(message))
    ) {
        return undefined;
    }

    if (reason !== undefined && ((state !== "failed" && state !== "cancelled") || typeof reason !== "string" || !ATTEMPT_REASONS.has(reason))) {
        return undefined;
    }

    return {
        attemptId,
        kind: "attempt",
        methodName,
        revision,
        state: state as AttemptStateWord,
        ...(typeof link === "string" && { link }),
        ...(typeof message === "string" && message !== "" && { message }),
        ...(typeof reason === "string" && { reason }),
    };
};

/** The document of a signed result, or `undefined` when it is not one the core signs. */
export const parseAuthDocument = (output: string | undefined): AttemptDocument | StatusDocument | undefined => {
    if (output === undefined || utf8Length(output) > MAX_DOCUMENT_BYTES) {
        return undefined;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(output);
    } catch {
        return undefined;
    }

    if (!isRecord(parsed)) {
        return undefined;
    }

    if (parsed.kind === "status") {
        return statusOf(parsed);
    }

    return parsed.kind === "attempt" ? attemptOf(parsed) : undefined;
};

/** The prefix a refused call's error carries (`REFUSAL_PREFIX` in `acp/lib/calls.ts`, which this module cannot import without a cycle). */
const REFUSAL_PREFIX = /^(The device refused the request|refused): ?/u;

/** What a refusal the computer or the desktop signed means, as a fixed word of ours; any other text is `unreachable`, never shown. */
const REFUSAL_WORDS: Readonly<Record<string, string>> = {
    agent_not_approved: "not_approved",
    cannot_sign_out: "cannot_sign_out",
    method_not_remote: "not_remote",
    no_such_attempt: "gone",
    sign_in_busy: "busy",
    sign_in_failed: "failed",
    sign_in_off: "switched_off",
};

/** The fixed word for why a sign-in call ended without a result. The text of the refusal is never kept. */
export const refusalWord = (error: string | undefined): string => {
    const signed = (error ?? "").replace(REFUSAL_PREFIX, "").trim();

    return Object.hasOwn(REFUSAL_WORDS, signed) ? (REFUSAL_WORDS[signed] as string) : "unreachable";
};
