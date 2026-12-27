import type { DraftFrom } from "@neore/backend/not-typed-text";

import type { Fetch } from "../auth/grant";

export interface StartedChat {
    contentType: string;
    /** A resend of a send the server already took (same `clientMessageId`): these are that send's ids, and nothing was saved again. */
    duplicate?: boolean;
    messageId: string;
    /** `null`, with no `streamToken` and `streaming: false`, when the start answered with no reply stream to follow. */
    streamId: string | null;
    streaming: boolean;
    streamToken?: string;
    threadId: string;
}

export interface StartChatBody {
    /** One per composed message, the same on every retry of it: the server saves the message once (`/chat/start`). */
    clientMessageId?: string;
    /** Where the prompt came from when the person did not type it: the server saves it marked. */
    draftFrom?: DraftFrom;
    /** The uploaded files the message carries (`attachments/`). With none, the message needs a prompt. */
    fileIds?: string[];
    model: string;
    prompt: string;
    threadId?: string;
}

/** The first send of this `clientMessageId` is still being saved (409): wait and send it again, it is no failure. */
export const START_IN_PROGRESS_CODE = "chat_start_in_progress";

/** The `clientMessageId` was used for a different request (422): a client bug, never retried. */
export const CLIENT_MESSAGE_ID_REUSED_CODE = "client_message_id_reused";

export class ChatError extends Error {
    /** The server's code for the error, lower-cased (`/chat/start` sends `CHAT_START_IN_PROGRESS`, the public API `chat_start_in_progress`). */
    public readonly code: string | undefined;

    /**
     * The gateway answered and refused the start (a 4xx status): the prompt was not taken. A 5xx may come after it was,
     * and a 409 `chat_start_in_progress` says it is being taken.
     */
    public readonly isRefusal: boolean;

    /** The HTTP status of the answer, when there was one. */
    public readonly status: number | undefined;

    public constructor(message: string, options: { code?: string; isRefusal?: boolean; status?: number } = {}) {
        super(message);
        this.name = "ChatError";
        this.code = options.code;
        this.isRefusal = options.isRefusal ?? false;
        this.status = options.status;
    }
}

/** The codes of a locked chat and of one the caller may not reach, lower-cased as `ChatError.code` holds them. */
const THREAD_REFUSAL_CODES = new Set(["thread_locked", "thread_not_found"]);

/** What a backend that does not send `THREAD_NOT_FOUND` yet answers for a chat the caller may not reach. */
const LEGACY_THREAD_NOT_FOUND = "Thread not found";

/**
 * A start into an existing chat the server will not take: it is locked, gone or no longer shared. Another 404 (an endpoint
 * that does not exist) and a rate limit are not: the prompt stays a returned prompt.
 */
export const isThreadRefusal = (error: unknown): boolean =>
    error instanceof ChatError && (THREAD_REFUSAL_CODES.has(error.code ?? "") || (error.status === 404 && error.message === LEGACY_THREAD_NOT_FOUND));

/**
 * A file of the message is no longer on the server, which deletes an upload no message names after a day. It looks for the files only of a
 * send it has not saved (`isSavedResend` in `chat/http.ts`), so this answer also says that no earlier try was saved.
 */
export const isFileGone = (error: unknown): boolean => error instanceof ChatError && error.status === 404 && error.message === "File not found";

/** The send's first try is still being saved: the same send, sent again shortly, gets its ids. */
export const isStartInProgress = (error: unknown): boolean => error instanceof ChatError && error.code === START_IN_PROGRESS_CODE;

/** The code of a message to a chat whose coding agent is still opening its session (`POST /hosts/send`). */
const SESSION_STARTING_CODE = "session_starting";

/** The chat's agent is still opening its session, which this very send may have started: nothing was taken, and the same send goes once it is open. */
export const isSessionStarting = (error: unknown): boolean => error instanceof ChatError && error.code === SESSION_STARTING_CODE;

/** The `clientMessageId` belongs to a different request. */
export const isClientMessageIdReused = (error: unknown): boolean => error instanceof ChatError && error.code === CLIENT_MESSAGE_ID_REUSED_CODE;

/** A server error code: a SCREAMING_CASE or snake_case token, not a sentence. */
const ERROR_CODE_PATTERN = /^[A-Za-z_]+$/u;

const isErrorCode = (value: unknown): value is string => typeof value === "string" && ERROR_CODE_PATTERN.test(value);

/**
 * The gateway sends `{ error: "CODE", message }` (from `/chat/start`), a plain string, or `{ error: { code, message } }`
 * (a rate limit, for one). The message prefers the readable text; the code is lower-cased.
 */
const errorDetails = (body: { error?: unknown; message?: unknown }): { code?: string; message?: string } => {
    const { error } = body;

    if (typeof error === "string") {
        return {
            ...isErrorCode(error) && { code: error.toLowerCase() },
            message: typeof body.message === "string" ? body.message : error,
        };
    }

    if (typeof error === "object" && error !== null) {
        const { code, message } = error as { code?: unknown; message?: unknown };

        return { ...isErrorCode(code) && { code: code.toLowerCase() }, ...typeof message === "string" && { message } };
    }

    return {};
};

/** Same bound as the web app's default third-party deadline (backend fetch-timeout). The reply stream is not bounded. */
export const CHAT_START_TIMEOUT_MS = 15_000;

/** POST /v1/chat on the gateway. The gateway forwards the bearer to the backend's /chat/start. */
export const startChat = async (input: { body: StartChatBody; fetch: Fetch; gatewayUrl: string; jwt: string }): Promise<StartedChat> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAT_START_TIMEOUT_MS);

    try {
        const response = await input.fetch(`${input.gatewayUrl}/v1/chat`, {
            body: JSON.stringify(input.body),
            headers: { Authorization: `Bearer ${input.jwt}`, "Content-Type": "application/json" },
            method: "POST",
            signal: controller.signal,
        });

        if (!response.ok) {
            let body: { error?: unknown; message?: unknown } = {};

            try {
                const parsed: unknown = await response.json();

                // JSON `null` or a bare value parses too: only an object can carry `error`.
                if (typeof parsed === "object" && parsed !== null) {
                    body = parsed as { error?: unknown; message?: unknown };
                }
            } catch {
                // A body that is not JSON keeps the status-based message.
            }

            const details = errorDetails(body);
            // A locked chat answers `{ code: "THREAD_LOCKED", error: "<sentence>" }`: the code is its own field.
            // A code a mutation threw (a lock that landed after the send's check) sits under `data.code` instead.
            const bodyCode = (body as { code?: unknown }).code ?? (body as { data?: { code?: unknown } }).data?.code;
            const code = details.code ?? (isErrorCode(bodyCode) ? bodyCode.toLowerCase() : undefined);
            const { message } = details;

            // A 5xx can come after the backend saved the prompt (a failed stream setup, a lost relay), and a 409
            // `chat_start_in_progress` is the first try still saving it: neither is a refusal.
            throw new ChatError(message ?? `Could not send (${response.status}).`, {
                ...code !== undefined && { code },
                isRefusal: response.status < 500 && code !== START_IN_PROGRESS_CODE,
                status: response.status,
            });
        }

        return (await response.json()) as StartedChat;
    } catch (error) {
        if (controller.signal.aborted) {
            // The request may have reached the gateway before the deadline: not a refusal.
            throw new ChatError("The gateway did not answer in time.");
        }

        throw error;
    } finally {
        clearTimeout(timer);
    }
};
