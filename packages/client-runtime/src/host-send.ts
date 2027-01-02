/**
 * A message into a coding-agent thread (`POST /hosts/send`, backend `acp/send.ts`), from the web app and the phone. The backend
 * stores the prompt, the turn's stream and the signed command in one write before it answers, so a request that
 * dies on the way is retried with the SAME request id and finds the first try, never a second turn. What the turn
 * is doing is read from the stream like any other viewer's, not from this answer.
 */
import { pullRequestOfLines } from "./pull-request-lines";
import { withUnlockProofBody } from "./unlock-proofs";

/** The backend's refusals, by the `error` field of the answer. */
export type HostSendError =
    | "busy"
    | "context_unsupported"
    | "earlier_session"
    | "fork_pending"
    | "key_codex_refused"
    | "left_organization"
    | "locked"
    | "moving"
    | "not_allowed"
    | "not_authenticated"
    | "not_found"
    | "offline"
    | "outdated"
    | "rate_limited"
    | "session_ended"
    | "session_starting"
    | "too_large"
    | "turn_not_running"
    | "turn_running"
    | "unreachable"
    | "worker_thread";

/**
 * `streamId` is the turn the message started, or, for a repeat of an earlier request (`duplicate`), the turn that request
 * started, which may have ended long ago. `messageId` is the saved prompt. Any may be missing from an answer that could not be read.
 */
export type HostSendResult =
    | { callId?: string; duplicate?: boolean; messageId?: string; ok: true; steered?: true; streamId?: string }
    | { error: HostSendError; ok: false };

const KNOWN: ReadonlySet<string> = new Set([
    "busy",
    "context_unsupported",
    "earlier_session",
    "fork_pending",
    "key_codex_refused",
    "left_organization",
    "locked",
    "moving",
    "not_allowed",
    "not_authenticated",
    "not_found",
    "offline",
    "outdated",
    "rate_limited",
    "session_ended",
    "session_starting",
    "too_large",
    "turn_not_running",
    "turn_running",
    "worker_thread",
]);

/** The longest prompt `/hosts/send` takes (`MAX_SEND_CHARS` in `backend/lunora/acp/lib/constants.ts`). */
export const MAX_HOST_PROMPT_CHARS = 30_000;

const errorOf = async (response: Response): Promise<HostSendError> => {
    try {
        const body = (await response.json()) as { error?: unknown };

        return typeof body.error === "string" && KNOWN.has(body.error) ? (body.error as HostSendError) : "unreachable";
    } catch {
        return "unreachable";
    }
};

const SEND_DEADLINE_MS = 30_000;

/** A 200's body. The message is sent whatever the body says; what it names is only a hint for the composer. */
const acceptedOf = async (response: Response): Promise<HostSendResult> => {
    try {
        const body = (await response.json()) as { callId?: unknown; duplicate?: unknown; messageId?: unknown; steered?: unknown; streamId?: unknown };

        return {
            ok: true,
            ...(body.duplicate === true && { duplicate: true }),
            ...(body.steered === true && { steered: true as const }),
            ...(typeof body.callId === "string" && { callId: body.callId }),
            ...(typeof body.messageId === "string" && { messageId: body.messageId }),
            ...(typeof body.streamId === "string" && { streamId: body.streamId }),
        };
    } catch {
        return { ok: true };
    }
};

export interface HostSendInput {
    /** Where the text came from when the person did not type it: the server saves it marked (`@neore/backend/not-typed-text`). */
    draftFrom?: string;
    /** Sends the text in place of that earlier prompt: the chat goes on from there. */
    fromMessageId?: string;
    /** Nothing but what the person typed, and commands they picked from the agent's list, is in the text. Said where `typed` cannot be: without either, no name in it counts. */
    own?: boolean;
    requestId: string;
    /** Adds the text to the turn that runs instead of starting one (the agent takes it at its next step); refused as `turn_not_running` when none does. */
    steer?: boolean;
    /** Strangers wrote some of the text. A text that holds lines of a pull request is sent with it whether the caller says so or not; it says so for one that no longer shows it. */
    taint?: "web";
    text: string;
    threadId: string;
    /** The person typed all of the text. Left out whenever the app put any of it there, or cannot tell: only then may other agents of theirs read it. */
    typed?: boolean;
}

/** Posts one message. Never rejects: a refusal comes back by its code, and anything that says nothing of the outcome as `unreachable`. */
export const postHostMessage = async (
    input: HostSendInput,
    options: { backendUrl: string; fetch: (url: string, init: RequestInit) => Promise<Response>; token: () => Promise<string | null | undefined> },
): Promise<HostSendResult> => {
    // A stalled connection must not leave the composer in its sending state for good. Not `AbortSignal.timeout`: Hermes has none.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_DEADLINE_MS);

    try {
        const token = await options.token();
        const isTainted = input.taint !== undefined || pullRequestOfLines(input.text) !== undefined;
        const response = await options.fetch(new URL("/hosts/send", options.backendUrl).href, {
            // A locked chat takes the message only with its live passcode proof, as /chat/start does.
            body: JSON.stringify(withUnlockProofBody({ ...input, ...(isTainted && { taint: "web" }) }, input.threadId)),
            headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
            method: "POST",
            signal: controller.signal,
        });

        return response.ok ? await acceptedOf(response) : { error: await errorOf(response), ok: false };
    } catch {
        return { error: "unreachable", ok: false };
    } finally {
        clearTimeout(timer);
    }
};
