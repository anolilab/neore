/**
 * Answers a coding agent's permission request from its alert's Approve or Deny, without the device API: the two backend calls come
 * in through {@link HostPermissionClient}, so it runs the same in a test.
 *
 * The alert names the request by its id alone. Deny declines it by that id. Approve reads the chat's pending requests when it is
 * tapped and sends the allow-once option of that same request: the alert never carried an option, and a request answered or ended
 * before the tap is not found, so a stale tap fails (the person is told it was not sent, `host-answer-failed.ts`) and never allows
 * another request. A request that runs a command (one with a `command`, or the agent's `execute` kind) is never approved from the alert, which cannot show it ({@link HOST_COMMAND}): the person is
 * told to answer in the chat, and Deny still works. That read is bounded ({@link PENDING_READ_TIMEOUT_MS}): a query waits for the connection, and an Approve tapped offline
 * must fail now, not fire minutes later when the phone reconnects. The server's own checks (`answerHostPermission`: the owner's thread, an option the agent offered, one answer per
 * request) apply as for the web.
 */
import { isNetworkFailure } from "@/offline/connectivity";

import type { HostPermissionAnswer } from "./approval-response";

/** The part of a pending request this reads: its id, and the options the server lists for it (allow once and reject once only). */
export interface PendingHostRequest {
    /** Set when the request runs a command: the alert cannot show it, so Approve is never sent for it. Only its presence is read, never its text. */
    command?: string;
    options: ReadonlyArray<{ kind: string; optionId: string }>;
    /** Set when the request proposes a plan, which the alert cannot show either. Only its presence is read. */
    plan?: string;
    requestId: string;
    /** Set when the request comes from a session Neore resumed, which the alert does not say. */
    resumed?: boolean;
    /** The kind the agent gave the tool call, when the computer sent it: `execute` runs a command even with none in `command`, and `switch_mode` proposes a plan even with none in `plan`. Only compared, never shown. */
    toolKind?: string;
}

/** Every answer from the alert names its channel, so the server refuses an allow of a request that runs a command. */
export type HostPermissionCall = { channel: "push-action"; decline: true; requestId: string; threadId: string } | { channel: "push-action"; optionId: string; requestId: string; threadId: string };

export interface HostPermissionClient {
    /** `answerHostPermission`: online only. A refusal the server answers (not an error) comes back as `sent: false` with its reason. */
    answer: (call: HostPermissionCall) => Promise<{ reason?: string; sent: boolean }>;
    /** `getHostPendingPermissions` for the chat; the read is given up when `signal` aborts. */
    pending: (threadId: string, signal: AbortSignal) => Promise<ReadonlyArray<PendingHostRequest>>;
}

/** How long Approve waits for the chat's pending requests before it fails. */
export const PENDING_READ_TIMEOUT_MS = 10_000;

/** The request is no longer waiting (answered, or the turn or session ended), or no longer offers an allow. Upper case: the listener logs it as a code. */
export const HOST_REQUEST_GONE = "HOST_REQUEST_GONE";

/** The request runs a command, which the alert does not show: Approve is not sent, and the person is told to answer where it is shown. */
export const HOST_COMMAND = "HOST_COMMAND";

/** The request proposes a plan, which the alert does not show: as {@link HOST_COMMAND}. */
export const HOST_PLAN = "HOST_PLAN";

/** The request comes from a resumed session, which the alert does not say: as {@link HOST_COMMAND}. */
export const HOST_RESUMED = "HOST_RESUMED";

/** The pending requests could not be read in time (offline, or no answer): nothing was sent. */
export const HOST_UNREACHABLE = "HOST_UNREACHABLE";

/** The answer call itself failed without a server refusal (a lost connection, a timeout): the answer may or may not have been queued. */
export const HOST_ANSWER_UNKNOWN = "HOST_ANSWER_UNKNOWN";

/** The server answered `sent: false` for a reason other than the request being gone. */
const REFUSAL_CODES: Readonly<Record<string, string>> = {
    busy: "HOST_BUSY",
    not_waiting: HOST_REQUEST_GONE,
    offline: "HOST_OFFLINE",
    outdated: "HOST_OUTDATED",
};

export class HostPermissionError extends Error {
    /** A machine code (`HOST_REQUEST_GONE`, `HOST_UNREACHABLE`, `HOST_COMMAND`, `HOST_PLAN`, `HOST_RESUMED`, `HOST_BUSY`, `HOST_OFFLINE`, `HOST_OUTDATED`, `HOST_REFUSED`, `HOST_ANSWER_UNKNOWN`), the only part of the failure that is logged. */
    public readonly code: string;

    public constructor(code: string) {
        super(code);
        this.name = "HostPermissionError";
        this.code = code;
    }
}

const readPending = async (client: HostPermissionClient, threadId: string): Promise<ReadonlyArray<PendingHostRequest>> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new HostPermissionError(HOST_UNREACHABLE));
        }, PENDING_READ_TIMEOUT_MS);
    });

    try {
        // A read given up after its deadline still settles later: the race holds a handler on it, so its failure is never unhandled.
        return await Promise.race([client.pending(threadId, controller.signal), deadline]);
    } finally {
        clearTimeout(timer);
    }
};

/** The codes the server throws before it queues anything (the thread is not the caller's, or locked; a bad option; a limit; no session): the answer was not queued. */
const REFUSAL_ERROR_CODES: ReadonlySet<string> = new Set(["BAD_REQUEST", "CONFLICT", "FORBIDDEN", "NOT_FOUND", "TOO_MANY_REQUESTS", "UNAUTHORIZED"]);

/**
 * Whether the call certainly queued nothing. Only the server's own refusals count, by an allow list of codes: any other error, a lost
 * response included, says nothing about whether the answer was queued. The client's `OFFLINE_NOT_QUEUED` counts only when it refused
 * before sending; the same code wrapping a failed send (it has a `cause`) does not, since that request may have arrived.
 */
export const isDefiniteRefusal = (error: unknown): boolean => {
    if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "string" || isNetworkFailure(error)) {
        return false;
    }

    if (REFUSAL_ERROR_CODES.has(error.code)) {
        return true;
    }

    // Refused before sending: no `cause`, which the same code carries when it wraps a send that failed.
    return error.code === "OFFLINE_NOT_QUEUED" && (!("cause" in error) || error.cause === undefined);
};

/**
 * Sends the answer. The server queues the call before it replies `{ sent: true }`, so an error that is not the server's refusal (a lost
 * connection, a timeout, a server error that is not a listed refusal) says nothing about whether the answer was queued: it becomes
 * {@link HOST_ANSWER_UNKNOWN}.
 */
const sendAnswer = async (client: HostPermissionClient, call: HostPermissionCall): Promise<void> => {
    let result: { reason?: string; sent: boolean };

    try {
        result = await client.answer(call);
    } catch (error: unknown) {
        throw isDefiniteRefusal(error) ? error : new HostPermissionError(HOST_ANSWER_UNKNOWN);
    }

    if (!result.sent) {
        throw new HostPermissionError((result.reason === undefined ? undefined : REFUSAL_CODES[result.reason]) ?? "HOST_REFUSED");
    }
};

/**
 * Answers the tap and returns true, or throws {@link HostPermissionError} (or the client's own error, offline for one) when it could not be
 * answered. `isCurrent` is asked after the pending read and right before the answer: once the account that tapped is no longer the
 * signed-in one, nothing is sent and it returns false, with no error to report.
 */
export const answerHostPermission = async (client: HostPermissionClient, answer: HostPermissionAnswer, isCurrent: () => boolean = () => true): Promise<boolean> => {
    const { requestId, threadId } = answer;
    let call: HostPermissionCall = { channel: "push-action", decline: true, requestId, threadId };

    if (answer.decision === "approve") {
        const pending = await readPending(client, threadId);

        // The read can outlast a sign-out: its result belongs to an account that is leaving, so it is not used.
        if (!isCurrent()) {
            return false;
        }

        const request = pending.find((candidate) => candidate.requestId === requestId);
        const allow = request?.options.find((option) => option.kind === "allow_once");

        // The alert shows no command, so it never allows one: refused here before anything is sent (the server refuses it too).
        if (request?.command !== undefined || request?.toolKind === "execute") {
            throw new HostPermissionError(HOST_COMMAND);
        }

        if (request?.plan !== undefined || request?.toolKind === "switch_mode") {
            throw new HostPermissionError(HOST_PLAN);
        }

        if (request?.resumed === true) {
            throw new HostPermissionError(HOST_RESUMED);
        }

        if (allow === undefined) {
            throw new HostPermissionError(HOST_REQUEST_GONE);
        }

        call = { channel: "push-action", optionId: allow.optionId, requestId, threadId };
    }

    if (!isCurrent()) {
        return false;
    }

    await sendAnswer(client, call);

    return true;
};
