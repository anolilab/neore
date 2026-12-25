import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";

import type { LocalWait } from "@/features/local-models/lib/openai-sse";
import type { UIMessage } from "@/lib/agent";
import type { AppError } from "@/lib/errors";
import type { useLunora } from "@/lib/lunora/crpc";

import type { RateLimitPause } from "../../thread/rate-limit-pause-notice";
import type { ThreadOwnerState } from "../../thread-list/lib/thread-state-rules";
import type { PendingAttachment } from "../stores/chat-ui-store";
import type { SendMessageOptions, SendOutcome } from "./send-message";
import type { ThreadLoad } from "./thread-load";

/**
 * Thread capabilities - what actions are available
 */
export interface ThreadCapabilities {
    attachments: boolean;
    cancel: boolean;
    copy: boolean;
    dictation: boolean;
    edit: boolean;
    reload: boolean;
    speak: boolean;
}

/**
 * Thread data from Lunora
 */
/** The exact row shape `chat_functions.getThread` returns (superset of {@link ThreadData}). */
export type ThreadRow = NonNullable<ReturnOf<typeof api.chat.functions.getThread>>;

export interface ThreadData extends ThreadOwnerState {
    _id: string;
    /** The agent the thread's active path runs on, once it has been switched (`agent/agent-switch.ts`). */
    activeAgent?: { kind: "model"; model: string };
    /** Each send runs on the model the gateway routes it to; the thread's own `model` is the fallback. */
    autoModel?: boolean;
    /** Set on a bot thread: the bot's model is the one that runs. */
    botId?: string | null;
    branchName?: string;
    branchPoint?: number;
    customSystemPrompt?: string;
    /** Set while the chat is in the trash. */
    deleted?: boolean;
    /** Set once a hard delete has started: the chat is going. */
    deletingAt?: number;
    /** The servers the owner turned off for this chat (`connector:<slug>`, `server:<name>`). Owner-only, never on a viewer's read. */
    disabledConnectors?: string[];
    enabledFeatures?: string[];
    /** Set on a group chat, whose participants answer in turn: no one model runs it. */
    groupChat?: unknown;
    isTemporary?: boolean;
    language?: string;
    /** Set while the chat has a passcode. A locked read without its proof is a stub that carries no mode. */
    lockedAt?: number | null;
    mode?: "text" | "image" | "video";
    model: string;
    multiChat?: boolean;
    /** The organization the chat is filed under; absent on a personal chat, and on a locked chat's stub. */
    organizationId?: string;
    /** Set while the chat is shared with its organization; unset otherwise. */
    orgSharedWith?: string;
    parentThreadId?: string;
    /** How much of a cloud run the owner leaves unasked; unset is "auto". Owner-only, never on a host thread. */
    permissionMode?: "auto" | "full" | "supervised";
    /** The project the chat is filed in; unset for a chat in none. */
    projectId?: string;
    reasoningEffort?: number;
    /** `host`: a coding agent on a paired computer runs the turns (`backend/lunora/acp/`). Unset: the cloud. */
    runner?: "host";
    statelessMode?: boolean;
    status?: string;
    title?: string;
    /** The owner. Absent on a public viewer's redacted copy. */
    userId?: string;
}

// --- Split Context Types ---

export interface ChatThreadContextValue {
    /** The chat whose composer serves these messages, where that is not `threadId` itself (a comparison column). */
    composerThreadId?: string;
    isNewThread: boolean;
    model: string;
    thread: ThreadData | null | undefined;
    threadId: string | undefined;
    /** Where the thread's read stands (`threadLoadOf`); absent where there is no such read (a stand-in provider): ready. */
    threadLoad?: ThreadLoad;
}

/** The chat whose composer takes what comes out of these messages. */
export const composerOwnerOf = (context: Pick<ChatThreadContextValue, "composerThreadId" | "threadId">): string | undefined =>
    context.composerThreadId ?? context.threadId;

export type ChatThreadIdentity = Pick<ChatThreadContextValue, "isNewThread" | "model" | "threadId">;

export interface ChatMessagesContextValue {
    isEmpty: boolean;
    loadMore: (numberItems: number) => void;
    messages: UIMessage[];
    messagesReady: boolean;
    messagesStatus: "LoadingFirstPage" | "LoadingMore" | "Exhausted" | "CanLoadMore";
}

export interface ChatStreamingContextValue {
    activeStreamId: string | null;
    /** Gateway URL for edge streaming */
    gatewayUrl: string | null;
    /** The model runs on a `local-browser` endpoint: the browser streams it and the backend saves text only. */
    isLocalModel: boolean;
    /** The running turn is the browser's own `local-browser` stream (not the picked model's). */
    isLocalStreaming: boolean;
    /** A media run of the signed-in person is pending and Stop can end it: it has no stream, so `activeStreamId` says nothing of it. */
    isMediaRunStoppable: boolean;
    /** The live reply is of a kind that can be paused. */
    isPausable?: boolean;
    isStreaming: boolean;

    /**
     * A reply runs in THIS thread. `isStreaming` also counts the browser's own local stream wherever it was sent, which
     * holds the composer; this one is for what belongs to the displayed thread alone.
     */
    isThreadStreaming: boolean;

    /** What the browser's own local turn in this chat waits for before its model answers. */
    localWait: LocalWait | undefined;
    /** The model of the media run this client has just sent in THIS thread, until its row settles: so the skeleton names it before any server row. */
    mediaRunModel?: string;
    /** The run is waiting out a provider's rate limit and resumes by itself (`getActiveStreamForThread`). */
    pause?: RateLimitPause | null;
    /** The person asked the reply to pause and it has not reached a step boundary yet. */
    pauseRequested?: boolean;

    /**
     * The stream this client just started, from the `/v1/chat` response. The
     * placeholder opens the gateway stream with it instead of waiting for the
     * live `activeStreamId` — for a new thread that wait was a whole
     * subscription seed after the navigation, all of it added to the time to
     * first token. `activeStreamId` stays authoritative once it reports.
     */
    pendingStreamId?: string | null;

    /** Whose account the running reply is on, when a teammate started it and the viewer may be told (`getActiveStreamForThread`). */
    startedBy?: string;
    streamingMessageId: string | null;
    /** HMAC stream token for gateway auth */
    streamToken: string | null;
    /** The running reply is someone else's and takes a message from the viewer, once its owner lets it in (`getActiveStreamForThread`). */
    takesTeammates?: boolean;
}

export interface ChatActionsContextValue {
    cancelStream: () => Promise<void>;
    capabilities: ThreadCapabilities;
    clearError: () => void;
    copyMessage: (messageId: string, format?: "markdown" | "plain") => void;
    /** Resolves to `false` when the edit was not taken: the caller keeps its text. */
    editMessage: (messageId: string, text: string) => Promise<boolean>;
    error: AppError | null;
    jwtToken: string;
    lunora: ReturnType<typeof useLunora>;
    /** Resolves with the outcome of the reply it regenerated, as `reloadMessage` does, so the banner can say why nothing started. */
    regenerate: () => Promise<boolean | "model-unavailable" | undefined>;

    /**
     * Resolves `false` when the reply's prompt is not among the loaded messages, so nothing was asked again.
     * Resolves `"model-unavailable"` for a local reply whose model is not the one selected now: it is not sent to another model.
     */
    reloadMessage: (messageId: string) => Promise<boolean | "model-unavailable" | undefined>;
    /** Resolves once the send has started or failed: a guest note's failure comes back here, not in the chat's error banner. */
    sendMessage: (text: string, attachments?: PendingAttachment[], options?: SendMessageOptions) => Promise<SendOutcome>;
}

/**
 * Chat context value (legacy combined type for backwards compat)
 */
export type ChatContextValue = ChatActionsContextValue & ChatMessagesContextValue & ChatStreamingContextValue & ChatThreadContextValue;
