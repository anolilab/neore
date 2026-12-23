import { mediaRunBy, STOPPABLE_MEDIA_MARKERS } from "@neore/backend/chat/media-run-stamp";
import type { Dispatch, RefObject, SetStateAction } from "react";

import type { UIMessage } from "@/lib/agent";
import { AppError, ErrorFactory } from "@/lib/errors";

import type { PendingSettings } from "../stores/model-store";

const HTTP_STATUS_RE = /HTTP (\d+)/;

/**
 * Whether `message` is a `/clear` divider. A scheduled task's run leaves the same part with `reason: "task_run"`, which
 * marks where that run began and cuts nothing.
 */
export const isClearDivider = (message: UIMessage): boolean =>
    message.parts.some((part) => part.type === "data-contextReset" && (part as { data?: { reason?: unknown } }).data?.reason === "clear");

/**
 * The messages after the last context reset (`/clear`) divider: a local model is sent only these, for a send, a
 * regenerate and an edit alike, as the server's reply context is cut at the same reset.
 */
export const afterLastContextReset = (messages: ReadonlyArray<UIMessage>): UIMessage[] => {
    const reset = messages.findLastIndex((message) => isClearDivider(message));

    return messages.slice(reset + 1);
};

/** Turns whatever a send, reload or edit threw into the `AppError` the chat shows. */
export const toAppError = (error_: unknown): AppError => {
    let appError: AppError;

    if (error_ instanceof Response) {
        appError = ErrorFactory.fromResponse(error_);
    } else if (error_ instanceof Error) {
        // Check if it's already an AppError
        if ("code" in error_ && "statusCode" in error_) {
            appError = error_ as AppError;
        } else {
            // Convert HTTP error messages
            const statusMatch = error_.message.match(HTTP_STATUS_RE);

            if (statusMatch?.[1]) {
                const status = Number(statusMatch[1]);

                appError = ErrorFactory.fromResponse(new Response(null, { status }));
            } else {
                appError = ErrorFactory.fromBackendError(error_);
            }
        }
    } else {
        appError = ErrorFactory.fromBackendError(error_);
    }

    return appError;
};

/** State updater dropping one message by id. */
export const withoutMessage =
    (id: string) =>
    (previous: UIMessage[]): UIMessage[] =>
        previous.filter((m) => m.id !== id);

/** State updater un-hiding optimistically hidden message ids. */
export const unhiding =
    (ids: ReadonlyArray<string>) =>
    (previous: Set<string>): Set<string> =>
        new Set([...previous].filter((id) => !ids.includes(id)));

/** An `AppError` passes through `handleError` untouched: a local message may name the LOCAL server's HTTP status. */
export const localModelError = (message: string): AppError => new AppError(message, { code: "LOCAL_MODEL_ERROR", statusCode: 502 });

/** The reply stream this provider started, for `cancelStream` to abort. */
export type StreamingMessage = { gatewayUrl?: string; messageId: string; streamId?: string; streamToken?: string; threadId: string };

/**
 * What a Stop aborts. The reply this provider is streaming has a message to name; a reply with none to name still has a
 * live stream — a run waiting out a provider's rate limit, after a reload, has saved no row yet — and the thread's own stop ends it.
 */
export const stopTarget = (input: { activeStreamId: string | null; streamingMessage: StreamingMessage | null }): "message" | "none" | "thread" => {
    if (input.streamingMessage) {
        return "message";
    }

    return input.activeStreamId ? "thread" : "none";
};

/**
 * Whether a Stop is for a media run: the composer is in an image, video or audio mode, or a media placeholder is still pending in the
 * chat (the person switched the composer back to text meanwhile). A media job is no stream, so the stream aborts reach nothing of it
 * (`backend/lunora/chat/media-stop.ts`).
 */
export const stopsMediaRun = (input: { composerMode: string; messages: ReadonlyArray<Pick<UIMessage, "parts" | "role">> }): boolean =>
    input.composerMode !== "text" ||
    input.messages.some(
        (message) =>
            message.role === "assistant" &&
            message.parts.some((part) => part.type === "text" && STOPPABLE_MEDIA_MARKERS.has((part as { text?: string }).text ?? "")),
    );

/**
 * How long a media send waits for the job's placeholder row before it stops showing as pending. A job that fails before it saves one (the
 * queue refused it, the agent could not be built) leaves no row to settle, and the thread would show a skeleton until a reload.
 */
export const MEDIA_PLACEHOLDER_WAIT_MS = 120_000;

/**
 * Whether a media run of `userId` is pending in the chat and Stop can end it: its placeholder carries a stoppable marker and names them as
 * the run's author (`neoreMedia.runBy`, written only for a run the backend's Stop can end). A run has no stream, so this is what the
 * composer's Stop follows for it.
 */
export const hasStoppableMediaRun = (messages: ReadonlyArray<Pick<UIMessage, "parts" | "role">>, userId: string | undefined): boolean =>
    userId !== undefined &&
    messages.some(
        (message) =>
            message.role === "assistant" &&
            message.parts.some((part) => {
                const { providerMetadata, text } = part as { providerMetadata?: unknown; text?: string; type: string };

                return part.type === "text" && STOPPABLE_MEDIA_MARKERS.has(text ?? "") && mediaRunBy(providerMetadata) === userId;
            }),
    );

/** The assistant messages that follow the prompt `promptId`, before the next prompt: what the thread shows of that prompt's reply. */
const repliesOfPrompt = <M extends Pick<UIMessage, "id" | "role">>(messages: ReadonlyArray<M>, promptId: string): M[] => {
    const start = messages.findIndex((message) => message.role === "user" && message.id === promptId);

    if (start === -1) {
        return [];
    }

    const following = messages.slice(start + 1);
    const next = following.findIndex((message) => message.role === "user");

    return (next === -1 ? following : following.slice(0, next)).filter((message) => message.role === "assistant");
};

/** The ids of the replies the thread already shows for a prompt: those of an earlier run of it, which a new run's wait must not mistake for its own. */
export const replyIdsOfPrompt = (messages: ReadonlyArray<Pick<UIMessage, "id" | "role">>, promptId: string): string[] =>
    repliesOfPrompt(messages, promptId).map((message) => message.id);

/**
 * Whether a run for the prompt `promptId` has a reply in a settled state (success, failed or stopped: a finished reply, whatever the run's
 * pending row was or was never seen to be). A job that failed in a second hands the sender's tab only the settled row, so waiting for a
 * pending one would never end. `known` are the replies the prompt had when the run was kicked off: an earlier run's, never this one's.
 */
export const hasSettledReplyForPrompt = (
    messages: ReadonlyArray<Pick<UIMessage, "id" | "role" | "status">>,
    promptId: string,
    known: ReadonlyArray<string>,
): boolean =>
    repliesOfPrompt(messages, promptId).some((message) => !known.includes(message.id) && (message.status === "success" || message.status === "failed"));

/**
 * Whether a media run of `userId` that answers the prompt `promptId` is pending in the chat and Stop can end it: the stoppable placeholder
 * that follows that prompt, before the next one, names them as the run's author. A pending run of another prompt does not count.
 */
export const hasStoppableRunForPrompt = (
    messages: ReadonlyArray<Pick<UIMessage, "id" | "parts" | "role">>,
    promptId: string,
    userId: string | undefined,
): boolean => {
    const start = messages.findIndex((message) => message.role === "user" && message.id === promptId);

    if (start === -1 || userId === undefined) {
        return false;
    }

    const following = messages.slice(start + 1);

    for (const message of following) {
        if (message.role === "user") {
            return false;
        }

        if (hasStoppableMediaRun([message], userId)) {
            return true;
        }
    }

    return false;
};

/** The pending settings that differ from the thread's own, as `getChangedSettings` returns them. */
export type ChangedSettings = Pick<PendingSettings, "customSystemPrompt" | "enabledFeatures" | "language" | "reasoningEffort" | "statelessMode">;

/**
 * The provider values every send, reload and edit body closes over. The bodies
 * live in sibling files but run inside the provider's own `useCallback`s, which
 * keep their dependency arrays; refs are passed whole because the bodies read
 * them AFTER an await.
 */
export interface ChatActionBase {
    authHeader: () => Record<string, string>;
    handleError: (error: unknown) => void;
    messagesRef: RefObject<UIMessage[]>;
    setError: Dispatch<SetStateAction<AppError | null>>;
    setIsRegenerating: Dispatch<SetStateAction<boolean>>;
    streamingMessageRef: RefObject<StreamingMessage | null>;
    threadId: string | undefined;
}
