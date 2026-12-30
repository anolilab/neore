import type { LegendListRef } from "@legendapp/list/react-native";
import { LegendList } from "@legendapp/list/react-native";
import type { SavedHostSteer } from "@neore/backend/acp/host-steers";
import type { HostStop } from "@neore/backend/acp/host-stop";
import type { SavedHostQuestion } from "@neore/backend/agent/ui-messages";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { DELETED_USER_MARKER } from "@neore/backend/gdpr/constants";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { isOwnPrompt } from "@neore/chat-ui/utils/message-author";
import { promptOriginOf } from "@neore/chat-ui/utils/prompt-origin";
import { hasClearDivider, installBearer, useRestoredOwnText } from "@neore/client-runtime";
import { randomUUID } from "expo-crypto";
import { useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import type { ComponentRef } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Keyboard, KeyboardAvoidingView, Platform, Pressable, Share, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAuth } from "@/auth/auth-state";
import { fetchAccessToken } from "@/auth/grant";
import { secureGrantStore } from "@/auth/secure-store";
import { BrowserLink } from "@/browser/browser-link";
import type { AgentChanges, OpenedDiff } from "@/chat/agent-changes/agent-patches";
import { CommentsDraft } from "@/chat/agent-changes/comments-draft";
import { agentPatches } from "@/chat/agent-changes/phone-agent-patches";
import { diffComments } from "@/chat/agent-changes/phone-diff-comments";
import type { AttachControl } from "@/chat/attachments/attach-menu";
import { AttachmentChips } from "@/chat/attachments/attachment-chips";
import type { SentFile } from "@/chat/attachments/attachment-list";
import { attachmentText } from "@/chat/attachments/attachment-text";
import type { ComposedMessage } from "@/chat/attachments/send-with-attachments";
import { clearSent, controlWhile, sendWithAttachments } from "@/chat/attachments/send-with-attachments";
import { useAddFiles } from "@/chat/attachments/use-add-files";
import { useAttachmentList } from "@/chat/attachments/use-attachment-list";
import type { StartedChat } from "@/chat/chat-api";
import { ChatError, isFileGone, isSessionStarting, isThreadRefusal, startChat } from "@/chat/chat-api";
import { ChatComposer } from "@/chat/chat-composer";
import type { ChatHistory, HistoryGap, HistoryPage } from "@/chat/chat-history";
import {
    createFillRunner,
    createLoadingOwner,
    fillHistory,
    hasOlder,
    newestRun,
    nextOlderCursor,
    olderPageOf,
    OPEN_FILL_ROWS,
    requiresFill,
    withFillTarget,
    withNewestPage,
    withOlderPage,
} from "@/chat/chat-history";
import type { ShownRow } from "@/chat/chunk-batcher";
import { appendTexts, createChunkBatcher } from "@/chat/chunk-batcher";
import type { ChatFile } from "@/chat/files/chat-files";
import { filesOf, isFilePart } from "@/chat/files/chat-files";
import { forgetChatFiles, openThreadFile } from "@/chat/files/file-tools";
import { voicePlayer } from "@/chat/files/phone-voice-player";
import { followSavedStart, forgetGoneChats } from "@/chat/gone-chats";
import { HostCommitEntry } from "@/chat/host-commit/host-commit-entry";
import { HostPermissionList } from "@/chat/host-permissions/host-permissions-list";
import { hostPermissionText } from "@/chat/host-permissions/text";
import { HostQuestionList } from "@/chat/host-questions/host-questions-list";
import { hostQuestionText } from "@/chat/host-questions/text";
import { steerWords, useAddToTurn } from "@/chat/host-run/add-to-turn";
import { AddedToTurnNotice } from "@/chat/host-run/added-to-turn-notice";
import { HostBar } from "@/chat/host-run/host-bar";
import { startHostTurn } from "@/chat/host-run/host-start";
import { HostTurnView } from "@/chat/host-run/host-turn-view";
import { postAddToTurn } from "@/chat/host-run/post-add";
import { RunGroup } from "@/chat/host-run/run-group";
import { registerWaitingSend } from "@/chat/host-run/stop-host-chat";
import { hostRunText, hostStopText, sentByText } from "@/chat/host-run/text";
import { useHistoryLoad } from "@/chat/host-run/use-history-load";
import type { HostSessionState } from "@/chat/host-run/use-host-session";
import { useHostSession } from "@/chat/host-run/use-host-session";
import { forgetLastThread, rememberLastThread } from "@/chat/last-thread-store";
import { HISTORY_PAGE_SIZE, readNewestRows } from "@/chat/message-pages";
import { displayTextOf, shareTextOf, voiceTranscriptOf } from "@/chat/message-parts";
import { MessageRowView } from "@/chat/message-row";
import { JumpControls } from "@/chat/own-messages/jump-controls";
import { useMessageJump } from "@/chat/own-messages/use-message-jump";
import type { ReturnedPrompt } from "@/chat/returned-prompts";
import { messageTextOf, returnedPrompts, UNSAVED_CHAT_PREFIX, useIsChatRefused, useKeptPrompts, useResendingPrompts, useReturnedPrompts } from "@/chat/returned-prompts";
import { ReturnedPromptList } from "@/chat/returned-prompts-list";
import { isScrolledToEnd, JUMP_CONTROLS_ROOM } from "@/chat/scroll-to-latest";
import type { SendSession } from "@/chat/send-sessions";
import { sendSessions } from "@/chat/send-sessions";
import { abortableSleep, afterStart, clientMessageIdFor, replyStreamOf, startWithRetries } from "@/chat/start-send";
import type { StreamDelta } from "@/chat/stream";
import { relayReply } from "@/chat/stream";
import { SubAgentQuestions } from "@/chat/sub-agent-questions/sub-agent-questions";
import { suggestibleReplyId, useSuggestedPrompt } from "@/chat/suggested-prompt/use-suggested-prompt";
import { ChatHeader } from "@/chat/thread-menu/chat-header";
import { unsentKeeper } from "@/chat/unsent-keeper";
import type { SendStage } from "@/chat/unsent-send";
import {
    failedSendAnnouncement,
    failedSendMessage,
    failedSendOutcome,
    FILES_REMOVED_MESSAGE,
    hasPromptPossiblySaved,
    replyCheckAnnouncement,
    shouldKeepClientMessageId,
    withoutUnsentRows,
} from "@/chat/unsent-send";
import { useIsAppActive } from "@/chat/use-app-active";
import { useDraftSource } from "@/chat/use-draft-source";
import { useMarkViewed } from "@/chat/use-mark-viewed";
import { useReplyConfirmation } from "@/chat/use-reply-confirmation";
import { useStopReply } from "@/chat/use-stop-reply";
import { loadConfig } from "@/lib/config";
import { DEFAULT_CHAT_MODEL } from "@/lib/defaults";
import { withCatch, withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { streamingFetch } from "@/lib/streaming-fetch";
import { useChatOnScreen } from "@/notifications/chat-on-screen";
import { offerPhonePush } from "@/notifications/use-phone-push";
import { MAX_MESSAGES_PER_THREAD } from "@/offline/cache";
import { mergeRows } from "@/offline/merge";
import { createMessageReadGate, readOlderMessages, readThreadMessages } from "@/offline/message-read";
import { OfflineBanner } from "@/offline/offline-banner";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";
import { requireOnline } from "@/offline/write-gate";
import { useSharedContent } from "@/share-in/use-shared-content";

import { COLORS } from "../../src/lib/colors";

/** A row on this screen; `finished` marks a local row whose send completed, which no server read has confirmed yet. */
type Row = ShownRow;

const rowKey = (row: Row): string => row.id;

const NEW_THREAD = "new";

/** Each unsaved chat gets its own returned-prompt key, so two new chats never share one; it lasts until the server gives the chat its thread id. */
const nextUnsavedChat = ((): () => string => {
    // A chat an earlier run of the app left keeps its key (`unsent-keeper.ts`): this run's never meet it.
    const run = Date.now().toString(36);
    let count = 0;

    return () => {
        count += 1;

        return `${UNSAVED_CHAT_PREFIX}${run}-${String(count)}`;
    };
})();

/** A new chat's screen moves to the chat its start opened, unless the send was stopped meanwhile (sign-out, leaving, a refusal). */
const shouldMoveRoute = (routeThreadId: string, startedThreadId: string, signal: AbortSignal): boolean => routeThreadId !== startedThreadId && !signal.aborted;
const RESENT_ELSEWHERE_MESSAGE = "The message was sent to the chat it first reached. Open it from your chats to see the reply.";
const RESENT_AS_NEW_CHAT_MESSAGE = "The message was sent as a new chat. Open it from your chats to see the reply.";
const ALREADY_RESENDING_MESSAGE = "This message is already being sent from another screen. Wait for it to finish.";
const REFUSED_MESSAGE = "This chat is locked or no longer available.";
/** A resend whose message the server had saved, in a chat its owner has put in the trash since: the message is there, and leaves this phone with the chat. */
const SAVED_IN_TRASH_MESSAGE = "This message was sent. Its chat is in the trash: restore the chat to see it.";
/** The code of a resend stopped because the chat the message was saved into is locked, deleted or in the trash. */
const SAVED_CHAT_GONE_CODE = "saved_chat_gone";
const SHARE_FAILED_MESSAGE = "The message could not be shared. Try again.";
const AWAIT_REPLY_MESSAGE = "Wait for the last reply to finish before sending another.";

/** A failed share fills an empty error slot; an error already on screen is not replaced by it. */
const withShareFailure = (current: string | null): string | null => current ?? SHARE_FAILED_MESSAGE;

/** A share that works clears the share failure on screen; any other error on screen is not the share's to clear. */
const withoutShareFailure = (current: string | null): string | null => {
    if (current === SHARE_FAILED_MESSAGE) {
        return null;
    }

    return current;
};

/** A confirmation that ends clears the wait message; any other message on screen is not the confirmation's to clear. */
const withoutAwaitReply = (current: string | null): string | null => {
    if (current === AWAIT_REPLY_MESSAGE) {
        return null;
    }

    return current;
};

/** A chat that reads again is no longer refused; any other message on screen is not this read's to clear. */
const withoutRefusal = (current: string | null): string | null => {
    if (current === REFUSED_MESSAGE) {
        return null;
    }

    return current;
};

/** A code for the app (`unreachable`), not a sentence. */
const ERROR_CODE = /^\w+$/u;

/** A failed reply with no words of its own says why: a turn that never reached its computer, for one. A code is for the app, not to read. */
const withFailure = (text: string, { error, hostStop, status }: { error?: string; hostStop?: HostStop; status: string }): string => {
    const stopText = hostStop === undefined ? undefined : hostStopText(hostStop);

    if (text === "" && stopText !== undefined) {
        return stopText;
    }

    if (text !== "" || status !== "failed" || !error || ERROR_CODE.test(error)) {
        return text;
    }

    return error;
};

/* eslint-disable no-underscore-dangle -- `_creationTime` is the Lunora document field, not a private one */
const toRow = (
    message: {
        _creationTime: number;
        agentName?: string;
        error?: string;
        hostChanges?: AgentChanges;
        hostQuestions?: SavedHostQuestion[];
        hostSteers?: SavedHostSteer[];
        hostStop?: HostStop;
        id: string;
        parts: unknown[];
        role: string;
        status: string;
        userId?: string;
    },
    threadId: string,
    syncedAt: number,
    readerId: string | undefined,
): Row => {
    const files = filesOf(message.parts, loadConfig().lunoraUrl, message.role);
    const voiceTranscript = voiceTranscriptOf(message.parts);
    const text = displayTextOf(message.parts, isFilePart);
    // Beside the agent's own words, never in them; with none, the reason is the row's text (`withFailure`).
    const origin = promptOriginOf(message.parts);
    const stopNote = text !== "" && message.hostStop !== undefined ? hostStopText(message.hostStop) ?? message.error : undefined;
    // A prompt that nobody typed says in the same place what sent it.
    const note = origin === undefined ? stopNote : sentByText(origin);

    return {
        createdAt: message._creationTime,
        ...files.length > 0 && { files },
        // Only the owner of the computer reads the files on it: a person the chat is shared with is shown none.
        ...message.hostChanges !== undefined && readerId !== undefined && message.userId === readerId && { hostChanges: message.hostChanges },
        ...message.hostQuestions !== undefined && message.hostQuestions.length > 0 && { hostQuestions: message.hostQuestions },
        ...message.hostSteers !== undefined && message.hostSteers.length > 0 && { hostSteers: message.hostSteers },
        id: message.id,
        ...hasClearDivider(message.parts) && { isClear: true as const },
        ...message.userId === DELETED_USER_MARKER && { isFromDeletedUser: true as const },
        // Whose chat it is, is not known here: a row that names nobody is not taken for the reader's.
        ...isOwnPrompt(message, { ownerId: undefined, viewerId: readerId }) && { isOwn: true as const },
        role: message.role,
        shareText: shareTextOf(message.parts),
        status: message.status,
        ...note !== undefined && { note },
        syncedAt,
        text: withFailure(text, message),
        threadId,
        updatedAt: message._creationTime,
        ...voiceTranscript !== undefined && { voiceTranscript },
    };
};
/* eslint-enable no-underscore-dangle */

/** When a read of older messages starts. Read here for the same reason as the ids below. */
const readStartedAt = (): number => Date.now();

/** The ids of a send's own rows. Made here and not in `send`: the React Compiler takes a clock read there for one of the render. */
const localRowIds = (): { assistantId: string; userId: string } => {
    const stamp = Date.now();

    return { assistantId: `pending-${stamp}`, userId: `user-${stamp}` };
};

/** A row made on this screen, before the server has stored it. It is never saved to the cache. */
const localRow = (id: string, role: string, threadId: string, text: string): Row => {
    const now = Date.now();

    return { createdAt: now, id, ...role === "user" && { isOwn: true as const }, role, shareText: text, status: "local", syncedAt: now, text, threadId, updatedAt: now };
};

/**
 * The caller's own terms, put back into a collaborator's rows of a shared thread (`restoreOwnText`, on the caller's own shard). Applied
 * where the rows are shown, so the saved copy and the cache keep the rows as the server sent them, placeholders and all. An action:
 * never queued offline, so a failed call leaves the placeholders.
 */
const restoreOwnTexts = async (texts: string[]): Promise<string[]> => await getClient().action(api.chat.sensitive_terms_store.restoreOwnText, { texts });

const byCreation = (rows: Row[]): Row[] => rows.toSorted((a, b) => a.createdAt - b.createdAt);

/** Marks a row on this screen as finished, so it can be shared before the server's copy replaces it. */
const finishRow = (rows: Row[], id: string): Row[] =>
    rows.map((row) => {
        if (row.id !== id) {
            return row;
        }

        return { ...row, finished: true };
    });

/** When the newest server-confirmed row on screen was read; local rows, and finished ones not yet re-read, do not count. */
const newestSyncedAt = (rows: Row[]): number | undefined => {
    let newest: number | undefined;

    for (const row of rows) {
        if (row.status !== "local" && row.finished !== true && (newest === undefined || row.syncedAt > newest)) {
            newest = row.syncedAt;
        }
    }

    return newest;
};

/** Back to where the chat was opened from; a chat opened by an alert or a link has the list to go to. */
const backToList = (router: Pick<ReturnType<typeof useRouter>, "back" | "canGoBack" | "replace">): void => {
    if (router.canGoBack()) {
        router.back();
    } else {
        router.replace("/");
    }
};

/** A steer starts a new row. The row before it stays unless it has no text yet: then it is not part of the reply. */
const withSteeredRow = (rows: Row[], previousId: string, steered: Row): Row[] => [
    ...rows.filter((row) => row.id !== previousId || row.text !== ""),
    steered,
];

const fetchMessagePage = (threadId: string, cursor: string | null, pageSize: number = HISTORY_PAGE_SIZE) =>
    getClient().query(api.chat.functions.getThreadUIMessages, {
        paginationOpts: { cursor, numItems: pageSize },
        threadId: threadId as Id<"threads">,
        withoutPatches: true,
    });

/** A fresh token for a send, also given to the client for the reads around it. */
const mintBearer = async (): Promise<string> => {
    const jwt = await fetchAccessToken({ fetch, lunoraUrl: loadConfig().lunoraUrl, store: secureGrantStore });

    if (jwt === null) {
        throw new ChatError("Your sign-in expired. Sign in again.");
    }

    installBearer(getClient(), jwt);

    return jwt;
};

/** One try of a send: to the chat's computer, or to the cloud. */
const startSend = async ({
    clientMessageId,
    draftFrom,
    fileIds,
    isHostSend,
    jwt,
    model,
    prompt,
    target,
    typed,
}: {
    clientMessageId: string;
    draftFrom: DraftFrom | undefined;
    /** Only ever a cloud chat's: one on a computer takes text only. */
    fileIds: string[] | undefined;
    isHostSend: boolean;
    jwt: string;
    /** A cloud chat's. */
    model: string;
    prompt: string;
    target: string | undefined;
    /** The message box's own words, all of them typed; not the app's (Continue, the comments on a diff) nor a prompt that came back. */
    typed: boolean;
}): Promise<StartedChat> => {
    const { gatewayUrl, lunoraUrl } = loadConfig();

    if (isHostSend && target !== undefined) {
        // No files can be added there, but the chat's session may have been read only after some were.
        if (fileIds !== undefined) {
            throw new ChatError(attachmentText().cloudOnly, { isRefusal: true });
        }

        return await startHostTurn({ backendUrl: lunoraUrl, clientMessageId, draftFrom, fetch, jwt, prompt, text: hostRunText(), threadId: target, typed });
    }

    return await startChat({ body: { clientMessageId, draftFrom, fileIds, model, prompt, threadId: target }, fetch, gatewayUrl, jwt });
};

/** Begins the send on the message's one record, a new one unless it is resent, and returns the record's id. */
const beginRecord = (
    chatKey: string,
    resent: ReturnedPrompt | undefined,
    { clientMessageId, draftFrom, files, model, prompt, target }: Pick<ReturnedPrompt, "clientMessageId" | "draftFrom" | "model" | "prompt"> & { files: ReadonlyArray<SentFile>; target: string | undefined },
): string => {
    if (resent) {
        returnedPrompts.beginResend(resent.id, { clientMessageId, model });

        return resent.id;
    }

    return returnedPrompts.beginSending(chatKey, {
        clientMessageId,
        ...draftFrom !== undefined && { draftFrom },
        ...files.length > 0 && { files },
        model,
        prompt,
        ...target !== undefined && { threadId: target },
    });
};

/** What a send takes from its message. `composed` is set for the message box's own, which the send empties. */
const partsOf = (message: ComposedMessage | ReturnedPrompt) => {
    if ("prompt" in message) {
        return { composed: undefined, files: message.files ?? [], from: message, isFixed: false, prompt: message.prompt };
    }

    const isFixed = message.isFixed === true;

    return { composed: isFixed || message.isComments === true ? undefined : message, files: message.files, from: undefined, isFixed, prompt: message.text.trim() };
};

/** Adding files to the message: not in a chat on a computer, which takes text only, and not before the server said which one this is. */
const attachControlOf = ({
    isDisabled,
    onPick,
    session,
    threadId,
}: AttachControl & { session: HostSessionState["session"]; threadId: string | undefined }): AttachControl | undefined => {
    if (session) {
        return undefined;
    }

    return { isDisabled: isDisabled || (threadId !== undefined && session === undefined), onPick };
};

const Chat = () => {
    const { share, threadId: routeThreadId, unsaved: unsavedParameter } = useLocalSearchParams<{ share?: string; threadId: string; unsaved?: string }>();
    const router = useRouter();
    const { hasToken, status, user } = useAuth();
    const accountId = user?.id;
    const { cache, refreshTick, reportRead } = useOffline();
    const composer = useWriteControl("composer");
    const sendControl = useWriteControl("send");
    const cancelControl = useWriteControl("cancel");
    const answerControl = useWriteControl("approve");
    const manageControl = useWriteControl("manage");
    // Once live rows are in, a late read of the cache must not touch the thread.
    const hasLiveRows = useRef(false);
    // Set when the server refused this chat (locked, gone): a late read of the cache must not paint it again.
    const isRefused = useRef(false);
    // Whether this chat has had a read land since it opened: the first one also fills older pages after it is painted.
    const hasOpened = useRef(false);
    // The chat a read of the server last showed: `undefined` once it is refused.
    const [readChatId, setReadChatId] = useState<string>();
    const readGate = useRef(createMessageReadGate());
    // Which chat a fill reads for: it moves when the screen leaves the chat or the chat is refused, and a fill of the
    // chat before stops. A newest-page read does not move it: the fill goes on from what that read left.
    const fillEpoch = useRef(0);
    // At most one fill at a time (`createFillRunner`): a refresh that lands mid-fill does not start a second one.
    const [fillRunner] = useState(createFillRunner<string>);
    // Whether this chat is the one on screen: a read that lands after another chat was pushed over it must not save it.
    const isFocusedRef = useRef(false);
    const [threadId, setThreadId] = useState<string | undefined>(routeThreadId === NEW_THREAD ? undefined : routeThreadId);
    const [rows, setRows] = useState<Row[]>([]);
    // The rows as the last write left them. Every write goes through `writeRows`, so a read can decide against the rows on
    // screen when it lands, not against the rows of the render it was started in.
    const rowsRef = useRef<Row[]>([]);
    const writeRows = useCallback((update: Row[] | ((current: Row[]) => Row[])) => {
        const next = typeof update === "function" ? update(rowsRef.current) : update;

        rowsRef.current = next;
        setRows(next);
    }, []);
    // The history's cursor and hole (`chat-history.ts`); its rows are `rowsRef`. Every read that changes the history
    // goes through `writeHistory`, so the rows, the cursor and the hole never disagree.
    const historyRef = useRef<{ fillTarget?: number; gap?: HistoryGap; olderCursor: string | null | undefined }>({ olderCursor: undefined });
    const [canLoadOlder, setCanLoadOlder] = useState(false);
    const readHistory = useCallback((): ChatHistory<Row> => {
        return { ...historyRef.current, rows: rowsRef.current };
    }, []);
    const writeHistory = useCallback(
        (apply: (history: ChatHistory<Row>) => ChatHistory<Row>) => {
            const next = apply(readHistory());

            historyRef.current = { fillTarget: next.fillTarget, gap: next.gap, olderCursor: next.olderCursor };
            writeRows(next.rows);
            setCanLoadOlder(hasOlder(next));
        },
        [readHistory, writeRows],
    );
    const [isLoadingOlder, setIsLoadingOlder] = useState(false);
    // Each fill and "Load older messages" press takes "Loading older messages" over; only the latest may end it.
    const [loadingOwner] = useState(() => createLoadingOwner(setIsLoadingOlder));
    // The composer's text. Only `ChatComposer` subscribes, so typing never re-renders this screen or its message list.
    const { attachments, draft } = useSharedContent(share, routeThreadId === NEW_THREAD);
    const { isUploading, items: attached } = useAttachmentList(attachments);
    const { add: addFiles, adding } = useAddFiles(attachments);
    const [sending, setSending] = useState(false);
    // Set while a send waits for its computer's agent to open (up to `SESSION_STARTING_WAIT_MS`, longer while it loads a long chat): what ends the wait and gives the message back.
    const [cancelHeld, setCancelHeld] = useState<(() => void) | undefined>();
    const [error, setError] = useState<string | null>(null);
    // The chat's prompts that did not go through, kept on the device until resent or discarded (`returned-prompts.ts`).
    // A list entry reopens the unsaved chat it names; a param that is not an unsaved chat's key (a crafted link) is ignored, and any
    // other new chat has a key of its own.
    const [unsavedChatKey] = useState(() => {
        // Only a key the app issued, whose queue still holds prompts: a link cannot make a queue for a key of its own choosing.
        if (typeof unsavedParameter === "string" && unsavedParameter.startsWith(UNSAVED_CHAT_PREFIX) && returnedPrompts.list(unsavedParameter).length > 0) {
            return unsavedParameter;
        }

        return nextUnsavedChat();
    });
    const chatKey = threadId ?? unsavedChatKey;
    const returned = useReturnedPrompts(returnedPrompts, chatKey);
    const resending = useResendingPrompts(returnedPrompts);
    const kept = useKeptPrompts(returnedPrompts);
    const listRef = useRef<LegendListRef>(null);
    // Whether the list shows its last message: the jump button shows whenever it does not, and while a reply streams.
    const [isAtEnd, setIsAtEnd] = useState(true);
    // Whether the list is high enough to have the jump controls over it: not in landscape with the keyboard up.
    const [hasJumpRoom, setHasJumpRoom] = useState(true);
    const insets = useSafeAreaInsets();
    const [keyboardShown, setKeyboardShown] = useState(false);
    // The header sits above this view, so the keyboard offset is the view's distance from the window top.
    const [topOffset, setTopOffset] = useState(0);
    const rootRef = useRef<ComponentRef<typeof View>>(null);
    const measureTopOffset = useCallback(() => {
        rootRef.current?.measureInWindow((_x, y) => setTopOffset(y));
    }, []);

    useEffect(() => {
        // The on-screen keyboard went up since the last time it went down: only then does its going down mean anything for focus.
        let isSoftKeyboardUp = false;
        const show = Keyboard.addListener("keyboardDidShow", () => {
            isSoftKeyboardUp = true;
            setKeyboardShown(true);
        });
        const hide = Keyboard.addListener("keyboardDidHide", () => {
            setKeyboardShown(false);

            // Android's Back closes the keyboard and keeps the focus, so the message box would never fold. A hardware keyboard that types with no
            // on-screen keyboard never raised one, so no hide follows and it keeps its focus.
            if (isSoftKeyboardUp && Platform.OS === "android") {
                TextInput.State.currentlyFocusedInput()?.blur();
            }

            isSoftKeyboardUp = false;
        });

        return () => {
            show.remove();
            hide.remove();
        };
    }, []);
    // The send in flight, if any: leaving the screen cuts its stream instead of letting it run on.
    const sendAbort = useRef<AbortController | null>(null);

    useEffect(() => () => sendAbort.current?.abort(), []);

    // Every refusal path (a newest-page read, a fill's older page, a reply check) stops what could still write into the
    // chat: the send streaming into it, any read in flight and the fill. A read calls it as soon as the server refuses,
    // before the saved copy is dropped, so a fill page landing meanwhile neither shows nor saves its rows.
    const stopWrites = useCallback(() => {
        sendAbort.current?.abort();
        readGate.current.invalidate();
        isRefused.current = true;
        fillEpoch.current += 1;
    }, []);

    // Nothing of a refused chat stays on screen: writes stop, and its rows, cursor and hole go.
    const clearRefusedScreen = useCallback(() => {
        stopWrites();
        // The chat opens again from its first page when a read succeeds, filling older history as on a first open.
        hasOpened.current = false;
        hasLiveRows.current = false;
        historyRef.current = { olderCursor: undefined };
        writeRows([]);
        setReadChatId(undefined);

        if (threadId !== undefined) {
            agentPatches.forget(threadId);
        }

        setCanLoadOlder(false);
        setError(REFUSED_MESSAGE);
    }, [stopWrites, threadId, writeRows]);

    // A refusal another screen (or the thread list, or a saved-send lookup) records for the chat on screen is handled as one this
    // screen reads itself: each new refusal, however many times the chat is refused, clears what is shown and stops what could write
    // it back. `handledRefusals` counts the refusals this screen has dealt with, so a second one is not taken for the first.
    const handledRefusals = useRef(0);

    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        handledRefusals.current = returnedPrompts.refusalCount(threadId);

        // A chat already refused when the screen opens shows none of its saved copy either, until a read of it succeeds.
        if (returnedPrompts.isRefused(threadId)) {
            stopWrites();
        }

        return returnedPrompts.subscribe(() => {
            const count = returnedPrompts.refusalCount(threadId);

            if (count > handledRefusals.current) {
                handledRefusals.current = count;
                clearRefusedScreen();
            }
        });
    }, [clearRefusedScreen, stopWrites, threadId]);

    // Locked, gone or no longer shared: the saved copy is dropped, and nothing of it stays on screen.
    const showRefused = useCallback(
        (refusedThreadId: string, { isPublished = false }: { isPublished?: boolean } = {}) => {
            // A published refusal already cleared the screen when it arrived. If a later authorized read has reopened the chat since
            // (the saved copy was still being dropped), this late call must not blank the reopened chat or abort a resend started on it.
            if (isPublished && !returnedPrompts.isRefused(refusedThreadId)) {
                return;
            }

            clearRefusedScreen();
            forgetChatFiles([refusedThreadId]);

            // Its returned prompts may be saved messages of it: none stays to read or resend. Once per refusal: a read's refusal was
            // published (and its prompts forgotten) when it arrived, before the saved copy was dropped, and a repeat of it now would
            // drop a prompt queued after the chat reopened.
            if (!isPublished) {
                returnedPrompts.forget(refusedThreadId);
            }

            handledRefusals.current = returnedPrompts.refusalCount(refusedThreadId);

            // A chat the server refuses is not reopened on launch, and only this account's record of it is forgotten.
            settleQuietly(accountId ? forgetLastThread({ threadId: refusedThreadId, userId: accountId }) : undefined);
        },
        [accountId, clearRefusedScreen],
    );

    // One older page of chat `id` from `cursor`, as the history takes it; `undefined` when it cannot be shown. A chat the
    // server refuses is cleared here, as the newest-page read clears it; other failures go to `onFailure`.
    const readOlderPage = useCallback(
        async (
            id: string,
            cursor: string,
            onFailure: (message: string) => void,
            isCurrent?: () => boolean,
        ): Promise<HistoryPage<Row> | undefined> => {
            const result = await readOlderMessages({
                cache,
                fetchPage: async () => {
                    // Stamped with when the read STARTED: a newer read that lands first must keep its copy in the cache.
                    const startedAt = Date.now();
                    const page = await fetchMessagePage(id, cursor);

                    return { olderCursor: page.isDone ? null : page.continueCursor, rows: page.page.map((message) => toRow(message, id, startedAt, accountId)) };
                },
                gate: readGate.current,
                isCurrent,
                // Public before the saved copy is dropped: a read landing meanwhile sees the refusal and writes nothing back.
                onRefusal: () => {
                    stopWrites();
                    returnedPrompts.forget(id);
                },
                threadId: id,
            });

            return olderPageOf(result, {
                onFailure,
                onRefused: () => {
                    showRefused(id, { isPublished: true });
                },
            });
        },
        [accountId, cache, showRefused, stopWrites],
    );

    // The run that joins the newest row is the chat's newest messages: saved as they are, up to the cache's limit, so a
    // chat reopened offline shows what was read here, not only the newest page.
    const saveNewestRun = useCallback(
        (id: string, syncedAt: number, isCurrent: () => boolean) => {
            if (!isCurrent()) {
                return;
            }

            const newest = newestRun(readHistory()).slice(-MAX_MESSAGES_PER_THREAD);

            settleQuietly(cache?.saveMessages(id, newest, { syncedAt }));
        },
        [cache, readHistory],
    );

    // Older pages read after the newest one is painted (`fillHistory`): through a hole first, then, for a chat just opened,
    // down to as far back as a chat opened before. "Load older messages" waits meanwhile. It runs through `fillRunner`,
    // which says whether it may go on (`isCurrent`): still this chat, and no fill asked for another.
    const fillOlderRows = useCallback(
        async (id: string, isCurrent: () => boolean) => {
            const startedAt = Date.now();
            const end = loadingOwner.begin();

            await withFinally(
                async () =>
                    await fillHistory({
                        // A failure of this fill shows as "Load older messages" shows it; one the screen moved on from does not.
                        fetchOlder: async (cursor) =>
                            await readOlderPage(
                                id,
                                cursor,
                                (message) => {
                                    if (isCurrent()) {
                                        setError(message);
                                    }
                                },
                                isCurrent,
                            ),
                        isCurrent,
                        read: readHistory,
                        save: (run) => {
                            if (isCurrent()) {
                                settleQuietly(cache?.saveMessages(id, run.slice(-MAX_MESSAGES_PER_THREAD), { syncedAt: startedAt }));
                            }
                        },
                        update: writeHistory,
                    }),
                end,
            );
        },
        [cache, loadingOwner, readHistory, readOlderPage, writeHistory],
    );

    // The newest page loads first, in one request, and is painted at once; older pages follow (`fillOlderRows`), and
    // "Load older messages" fetches the rest one page at a time.
    const loadMessages = useCallback(
        async (id: string) => {
            // When this read began: a refusal recorded after that moment is not undone by its answer (`returnedPrompts.allow`).
            const readBeganAt = Date.now();
            const result = await readThreadMessages({
                cache,
                // A page is oldest first inside (`toUIMessages` sorts it ascending), so its rows read oldest first.
                fetchRows: async (startedAt) =>
                    await readNewestRows(
                        async (cursor, pageSize) => await fetchMessagePage(id, cursor, pageSize),
                        (message) => toRow(message, id, startedAt, accountId),
                    ),
                gate: readGate.current,
                // The read succeeded: a refusal older than it is lifted, one that stays (a deleted chat, a lock newer than the read) keeps the page off the disk.
                isRefused: () => {
                    returnedPrompts.allow(id, readBeganAt);

                    return returnedPrompts.isRefused(id);
                },
                // Public before the saved copy is dropped: a read landing meanwhile sees the refusal and writes nothing back.
                onRefusal: () => {
                    stopWrites();
                    returnedPrompts.forget(id);
                },
                threadId: id,
            });

            switch (result.kind) {
                case "failed": {
                    setError(result.message);
                    break;
                }
                case "refused": {
                    showRefused(id, { isPublished: true });
                    reportRead("succeeded");
                    break;
                }
                case "rows": {
                    returnedPrompts.allow(id, readBeganAt);

                    // A chat the server deleted stays refused whatever a read of it answers: its page is never shown.
                    if (returnedPrompts.isRefused(id)) {
                        clearRefusedScreen();
                        reportRead("succeeded");
                        break;
                    }

                    isRefused.current = false;
                    hasLiveRows.current = true;
                    setReadChatId(id);

                    // Older rows on screen stay (loaded ones, and the saved ones the cache painted); a hole below the
                    // newest page is marked and filled after the paint.
                    const isOpening = !hasOpened.current;

                    hasOpened.current = true;
                    writeHistory((history) => {
                        const next = withNewestPage(history, { olderCursor: result.olderCursor, rows: result.rows });

                        // A chat just opened fills to as far back as it opened before; a fill a read stopped goes on here.
                        return isOpening ? withFillTarget(next, OPEN_FILL_ROWS) : next;
                    });

                    if (requiresFill(readHistory())) {
                        const epoch = fillEpoch.current;

                        settleQuietly(fillRunner.request({ fill: fillOlderRows, isCurrent: () => fillEpoch.current === epoch, key: id }));
                    }

                    setError(withoutRefusal);

                    // Only a chat the server has just let this account read is saved as the one to reopen.
                    if (accountId && isFocusedRef.current) {
                        settleQuietly(rememberLastThread({ threadId: id, userId: accountId }));
                    }

                    reportRead("succeeded");
                    break;
                }
                case "unreachable": {
                    // No answer is not an error to show: the saved messages stay, under the offline banner.
                    reportRead("failed");
                    break;
                }
                default: {
                    // Superseded by a newer read, which reports for itself.
                    break;
                }
            }
        },
        [accountId, cache, fillOlderRows, fillRunner, readHistory, clearRefusedScreen, reportRead, showRefused, stopWrites, writeHistory],
    );

    // One older page: the rest of a hole first, then below the run (`nextOlderCursor`). Answers whether it was read.
    const loadOlder = async (): Promise<boolean> => {
        const cursor = nextOlderCursor(readHistory());

        if (!threadId || cursor === null || isLoadingOlder) {
            return false;
        }

        const id = threadId;
        const isCurrent = readGate.current.watch();
        const startedAt = readStartedAt();
        const end = loadingOwner.begin();

        // `withFinally`, not `try … finally`: the React Compiler skips a component that holds a `finally`.
        const isRead = await withFinally(async () => {
            const page = await readOlderPage(id, cursor, setError);

            if (page === undefined) {
                return false;
            }

            // Applied only where it was read from: a newest-page read that landed meanwhile may have moved the history.
            writeHistory((history) => withOlderPage(history, page, cursor));

            return true;
        }, end);

        saveNewestRun(id, startedAt, isCurrent);

        return isRead;
    };

    // The saved messages paint first; live rows replace them, and a cached row never replaces a newer live one.
    useEffect(() => {
        if (status !== "signed-in" || !threadId || !cache) {
            return undefined;
        }

        let isCancelled = false;

        const showCached = async () => {
            // An unreadable cache is an empty one.
            const cached = await withCatch(async () => await cache.loadMessages(threadId), (): Row[] => []);

            if (!isCancelled && !hasLiveRows.current && !isRefused.current && cached.length > 0) {
                writeRows((current) => byCreation(mergeRows(current, cached)));
            }
        };

        showCached();

        return () => {
            isCancelled = true;
        };
    }, [cache, status, threadId, writeRows]);

    useEffect(() => {
        const gate = readGate.current;

        // A read begun for another chat must not land on this one, and the next chat fills its history when it opens.
        return () => {
            gate.invalidate();
            fillEpoch.current += 1;
            hasOpened.current = false;

            // The chat is left: what was read of its files goes with it.
            if (threadId !== undefined) {
                agentPatches.forget(threadId);
            }
        };
    }, [threadId]);

    useFocusEffect(
        useCallback(() => {
            isFocusedRef.current = true;

            return () => {
                isFocusedRef.current = false;
                voicePlayer.close();
            };
        }, []),
    );

    // The reply checks run in a hook; the screen decides what a refusal or a settled check means for the chat.
    const onConfirmationRefused = useCallback(
        (refusedThreadId: string) => {
            // A chat the reader can no longer open is cleared now, not by a read that may not run.
            showRefused(refusedThreadId);
            settleQuietly(cache?.forgetThreads([refusedThreadId]));
        },
        [cache, showRefused],
    );
    const onConfirmationEnded = useCallback(() => {
        setError(withoutAwaitReply);
    }, []);
    const onReplyChecked = useCallback((outcome: "confirmed" | "unconfirmed") => {
        // A chat refused meanwhile can no longer be read: nothing is said of its reply.
        if (!isRefused.current) {
            AccessibilityInfo.announceForAccessibility(replyCheckAnnouncement(outcome));
        }
    }, []);
    const isFocused = useIsFocused();
    const isAppActive = useIsAppActive();
    const { addConfirmation, confirmTick, isAwaitingReply } = useReplyConfirmation({
        fetchPage: fetchMessagePage,
        // Nobody sees a check's result behind another screen or with the app in the background.
        isPaused: !isFocused || !isAppActive,
        onAnnounce: onReplyChecked,
        onEnded: onConfirmationEnded,
        onRefused: onConfirmationRefused,
        threadId,
    });

    // Only a chat on screen speaks: a covered one has no controls in view, and a late notice would interrupt the screen being used.
    const announceWhenShown = (message: string): void => {
        if (isFocusedRef.current) {
            AccessibilityInfo.announceForAccessibility(message);
        }
    };
    const isChatRefused = useIsChatRefused(returnedPrompts, chatKey);
    const savedDraft = useDraftSource({ cache, chatKey, isRefused, isUnsaved: unsavedParameter !== undefined || share !== undefined, threadId });
    const readableThreadId = status === "signed-in" && hasToken ? threadId : undefined;
    const stopping = useStopReply({ announce: announceWhenShown, getClient, threadId: readableThreadId });

    // What this chat shows by itself raises no alert over it.
    useChatOnScreen({ isFocused, isRefused: isChatRefused, threadId: readableThreadId });

    // Seen on screen with the app in front: the chat's unread reply is marked read, as on the web.
    useMarkViewed({ getClient, isAppActive, isFocused, isReplying: stopping.isRunning, isSending: sending, threadId: readableThreadId });

    const hostText = hostRunText();
    // The coding agent behind a chat that runs on a computer.
    const host = useHostSession({
        client: getClient,
        isShown: !isChatRefused && readChatId === chatKey,
        isTurnRunning: stopping.isHost,
        text: hostText,
        threadId: readableThreadId,
    });
    // An agent's turn that ended saved its reply, even one too short to be seen running.
    const endedHostStreamId = host.session?.lastEndStreamId;

    useEffect(() => {
        // Without a token (a launch with no network) the saved messages are all there is; the read waits for one.
        if (readableThreadId && !sending) {
            loadMessages(readableThreadId);
        }
    }, [confirmTick, endedHostStreamId, loadMessages, readableThreadId, refreshTick, sending, stopping.endedCount]);

    // A send the server did not accept, or whose answer was lost, keeps its prompt as a returned prompt and drops its local
    // rows: no read will confirm them. The prompt keeps its `clientMessageId`, so resending it cannot save it twice; the
    // server answers a resend of a saved one with its ids. Only an id the server says belongs to another request is dropped.
    const settleFailedSend = ({
        chat,
        clientMessageId,
        error: failure,
        hasEarlierTry,
        id,
        ids,
        isAborted,
        stage,
    }: {
        chat: string;
        clientMessageId: string;
        error: unknown;
        /** An earlier try of this message got no answer: it may have been saved, and a later one stopped or refused does not erase that. */
        hasEarlierTry: boolean;
        /** The message's record in the store. */
        id: string;
        ids: { assistant: string; user: string };
        isAborted: boolean;
        stage: SendStage;
    }) => {
        if (failedSendOutcome(stage) === "accepted") {
            return;
        }

        writeRows((current) => withoutUnsentRows(current, [ids.user, ids.assistant]));

        // The chat was refused while this send ran: its prompt is not given back into a chat that cannot take it.
        if (isRefused.current || returnedPrompts.isRefused(chat)) {
            returnedPrompts.remove(id);

            return;
        }

        returnedPrompts.settle(id, {
            clientMessageId: shouldKeepClientMessageId(failure) ? clientMessageId : null,
            mayHaveBeenSent: !isFileGone(failure) && (hasEarlierTry || (stage === "requested" && hasPromptPossiblySaved(failure))),
            reason: failedSendMessage(failure, stage, { hasEarlierTry, isAborted }),
        });
    };

    // After a start answered: `true` when the send was stopped while it was out (sign-out, leaving, a refusal) and changes
    // nothing more here, since the server has the message. One sign-out stopped also drops its local rows and its hold, as
    // its failure would (`afterStart`).
    const isStoppedAfterStart = ({
        controller,
        ids,
        sendSession,
    }: {
        controller: AbortController;
        ids: { assistant: string; user: string };
        sendSession: SendSession;
    }): boolean => {
        const next = afterStart({ isAborted: controller.signal.aborted, isSignedOut: sendSession.isSignedOut() });

        if (next === "signed-out") {
            writeRows((current) => withoutUnsentRows(current, [ids.user, ids.assistant]));
        }

        return next !== "continue";
    };

    // A start accepted: its chat is this screen's, the prompt is complete, and a new chat's screen moves to it.
    const acceptStart = ({
        controller,
        sender,
        started,
        userId,
    }: {
        controller: AbortController;
        sender: string | undefined;
        started: StartedChat;
        userId: string;
    }) => {
        // A new chat's other returned prompts follow it to its thread, before the screen reads that thread's list.
        if (threadId === undefined) {
            returnedPrompts.move(unsavedChatKey, started.threadId);
        }

        setThreadId(started.threadId);

        // A reply, a question or an approval may now arrive while the app is in the background.
        if (sender) {
            offerPhonePush(sender);
        }

        // The prompt is complete once the server has accepted it, whether or not the screen's next read succeeds.
        writeRows((current) => finishRow(current, userId));

        // A send stopped meanwhile (sign-out, leaving, a refusal) keeps its result but moves no route.
        if (shouldMoveRoute(routeThreadId, started.threadId, controller.signal)) {
            router.setParams({ threadId: started.threadId });
        }
    };

    // For a returned prompt of a new chat whose answer was lost: finds the chat the server saved it into, so a lock or delete on that chat
    // applies to the item before it is sent again (`followSavedStart`). Asked on every resend, linked item or not: a chat that was not
    // writable then may be so no longer. A failed lookup lets the resend go: the server checks the same chat when it answers.
    const savedChatStop = async (item: ReturnedPrompt, target: string | undefined): Promise<ChatError | undefined> => {
        const outcome = target === undefined ? await followSavedStart(getClient(), { cache, userId: accountId }, item) : undefined;

        if (outcome === undefined || outcome === "ok") {
            return undefined;
        }

        // Its person can no longer write, but nothing hides the chat: the prompt stays. In every other case it went with the chat.
        if (outcome === "denied") {
            return new ChatError("You can no longer send to this chat.", { code: "thread_unavailable", isRefusal: true, status: 403 });
        }

        return new ChatError(outcome === "trashed" ? SAVED_IN_TRASH_MESSAGE : REFUSED_MESSAGE, { code: SAVED_CHAT_GONE_CODE, isRefusal: true, status: 403 });
    };

    // Sends the composer's message, its files uploaded, or words of the app's own (Continue), or resends a returned prompt. The last
    // two leave the composer as it is.
    const send = async (message: ComposedMessage | ReturnedPrompt) => {
        const { composed, files, from, isFixed, prompt } = partsOf(message);

        // An item discarded since its button was rendered is not sent: the press acted on a row that was already gone.
        if (from && !returnedPrompts.has(from.id)) {
            return;
        }

        if (sending || sendControl.disabled || (!prompt && files.length === 0)) {
            return;
        }

        const wait = host.block ?? (isAwaitingReply ? AWAIT_REPLY_MESSAGE : undefined);

        if (wait !== undefined) {
            setError(wait);

            return;
        }

        // Sending the text of a returned prompt is a resend of it, under its id, so the server saves it once.
        // Typed text is a resend of an item of this very chat (a new chat has its own key) that named the same target: two new chats never share a send.
        // The app's own words are never one: the same words later ask for another turn.
        const sameText = isFixed || files.length > 0 ? undefined : returnedPrompts.withPrompt(chatKey, prompt);
        // A unique match in this chat's own queue is a resend whatever chat the item first named: it keeps that target (below), so the
        // server binds the id to the request it first saw.
        const resent = from ?? sameText;

        // Another screen is already resending this item: its answer settles it, and no second request starts beside it.
        if (resent && returnedPrompts.resending().has(resent.id)) {
            setError(ALREADY_RESENDING_MESSAGE);

            return;
        }

        // The target the send names: a resent item keeps its own, whichever chat it is shown in now.
        const target = resent === undefined ? threadId : resent.threadId;
        const controller = new AbortController();
        // The account that sends: the offer below is its, even if another account is signed in by the time it lands.
        const sender = accountId;
        const clientMessageId = clientMessageIdFor(resent, randomUUID);
        const draftFrom = resent === undefined ? message.draftFrom : resent.draftFrom;
        const isTyped = composed?.isTyped === true && draftFrom === undefined;
        // The server binds the id to the model as well: a resend names the one its first send did, whatever the app uses by now.
        const model = resent?.model ?? DEFAULT_CHAT_MODEL;
        const fileIds = files.length === 0 ? undefined : files.map(({ id }) => id);

        sendAbort.current = controller;

        // Sign-out stops this send, retries included (`sendSessions`), and marks it the departed account's.
        const sendSession = sendSessions.begin(controller);

        setSending(true);
        setError(null);

        // Announced when a reply starts and when it finishes. The deltas stay silent: an announcement on each would flood the reader.
        // A computer has to take the message first: its own stages are announced instead (`HostTurnView`).
        if (!host.session) {
            AccessibilityInfo.announceForAccessibility("Assistant is replying");
        }

        // The message's one record, from before it leaves the box until the server has it: on the phone too, so an app that is killed meanwhile
        // shows it again (`unsent-keeper.ts`). A resend goes on with its item's, which is off limits to Discard and Resend in every screen.
        const recordId = beginRecord(chatKey, resent, { clientMessageId, draftFrom, files, model, prompt, target });

        if (composed) {
            clearSent(draft, composed.text);
            attachments.clear();
        }

        const { assistantId, userId } = localRowIds();

        readGate.current.invalidate();
        writeRows((current) => [
            ...current,
            localRow(userId, "user", threadId ?? NEW_THREAD, messageTextOf(prompt, files)),
            localRow(assistantId, "assistant", threadId ?? NEW_THREAD, ""),
        ]);

        // How far the send got decides whether a failure gives the prompt back (`settleFailedSend`).
        const progress: { mayHaveSaved: boolean; stage: SendStage } = { mayHaveSaved: false, stage: "before-request" };
        // Ends the tries alone: by the person's Cancel of a held message, or with the send. A try the server takes before a Cancel reaches it goes on as any send.
        const tries = new AbortController();

        const endTries = () => {
            tries.abort();
        };
        let stopWaiting: (() => void) | undefined;
        const showHeld = (isHeld: boolean) => {
            // A state setter calls a function it is given, so the callback goes in as the result of one.
            setCancelHeld(isHeld ? () => endTries : undefined);
            stopWaiting?.();
            stopWaiting = isHeld && target !== undefined ? registerWaitingSend(target, endTries) : undefined;
        };

        controller.signal.addEventListener("abort", endTries, { once: true });

        // The send as a closure run by `withCatch` and `withFinally` below, not a `try` around it: the React Compiler skips
        // a component that holds a `finally`, or a `throw` inside a `try`.
        const deliver = async () => {
            const jwt = await mintBearer();

            // A prompt of a new chat whose answer was lost: its chat may have been locked or deleted since (`savedChatStop`).
            const stop = resent ? await savedChatStop(resent, target) : undefined;

            if (stop) {
                throw stop;
            }

            const isHostSend = await host.isHostSend(target);

            // No request before the message is on the phone: one that was sent and then forgotten could be sent a second time, under another id.
            await unsentKeeper.whenWritten();

            // Nothing is held back for later: a send that finds the app offline is refused, not queued. Online, the same send
            // is tried again while its first try is still being saved, or when a try gets no answer (`startWithRetries`). A
            // resend the server already took answers with that send's ids (`duplicate`), and opens that chat like any start.
            const started = await requireOnline({ isOffline: sendControl.disabled }, () => startWithRetries({
                attempt: async () => {
                    // A request goes out with the first try: a send stopped before it sent nothing.
                    progress.stage = "requested";

                    try {
                        return await startSend({ clientMessageId, draftFrom, fileIds, isHostSend, jwt, model, prompt, target, typed: isTyped });
                    } catch (attemptError) {
                        showHeld(isSessionStarting(attemptError));

                        // A try with no answer may have been saved; a later try's refusal says nothing of it.
                        if (hasPromptPossiblySaved(attemptError)) {
                            progress.mayHaveSaved = true;
                        }

                        throw attemptError;
                    }
                },
                isLoading: host.isLoadingHistory,
                signal: tries.signal,
                // Cut short when the send is stopped, so a stopped send settles at once, not after its retry delay.
                sleep: async (ms) => {
                    await abortableSleep(ms, tries.signal);
                },
            }));

            showHeld(false);

            // The start answered, so the server has the message: its record is done, even if the screen was left meanwhile.
            returnedPrompts.remove(recordId);
            diffComments.accepted(started.threadId, prompt);

            if (isStoppedAfterStart({ controller, ids: { assistant: assistantId, user: userId }, sendSession })) {
                return;
            }

            // A resend of an item from another chat, answered with the chat the prompt first reached: the composer and the chat on
            // screen stay as they were. The reply is not followed here; the person is told where the message went.
            if (resent && threadId !== undefined && started.threadId !== threadId) {
                writeRows((current) => withoutUnsentRows(current, [userId, assistantId]));
                // Only a duplicate went back to a chat the first try reached; any other answer is a chat this send made.
                const notice = started.duplicate === true ? RESENT_ELSEWHERE_MESSAGE : RESENT_AS_NEW_CHAT_MESSAGE;

                setError(notice);

                announceWhenShown(notice);

                return;
            }

            progress.stage = "accepted";
            acceptStart({ controller, sender, started, userId });

            const replyStream = replyStreamOf(started);

            // No reply stream to follow (`streaming: false`): the message went through, and its saved reply is read from the
            // chat instead (the confirmation's read once `sending` ends). Its empty placeholder row goes.
            if (replyStream === undefined) {
                writeRows((current) => withoutUnsentRows(current, [assistantId]));

                // Its reply is read from the chat afterwards and may not exist: what is said waits for those checks (`onReplyChecked`).
                // Not an agent's turn, which can run for an hour: it is shown as it runs (`HostTurnView`), and its end reads the saved reply.
                if (!isHostSend) {
                    addConfirmation({ announces: true, holdsSend: false, messageId: started.messageId, steers: 0, threadId: started.threadId });
                }

                return;
            }

            let isSteered = false;
            // The row the text goes into. A steer starts a new row, so the text before it stays on screen; the server
            // saves that text as a message of its own.
            let activeId = assistantId;
            let steerCount = 0;
            // Deltas land at most once a frame, each batch in one update that replaces only the streaming row.
            const chunks = createChunkBatcher({
                apply: (texts) => {
                    writeRows((current) => appendTexts(current, texts));
                },
                cancelFrame: cancelAnimationFrame,
                requestFrame: requestAnimationFrame,
                signal: controller.signal,
            });
            const onDelta = ({ restart, text }: StreamDelta) => {
                // A send that was stopped, by a refusal of its chat or by leaving the screen, writes nothing more.
                if (controller.signal.aborted) {
                    chunks.discard();

                    return;
                }

                if (restart) {
                    // The text before the steer lands in its own row first.
                    chunks.flush();
                    isSteered = true;
                    const previousId = activeId;

                    steerCount += 1;
                    activeId = `${assistantId}-${steerCount}`;
                    const steered = localRow(activeId, "assistant", threadId ?? NEW_THREAD, text);

                    writeRows((current) => withSteeredRow(current, previousId, steered));

                    return;
                }

                chunks.add(activeId, text);
            };
            // The batcher stops listening to the send once the stream has settled, however it ended.
            const outcome = await withFinally(
                async () =>
                    await relayReply({
                        fetch: streamingFetch,
                        gatewayUrl: loadConfig().gatewayUrl,
                        onDelta,
                        signal: controller.signal,
                        streamToken: replyStream.streamToken,
                    }),
                chunks.detach,
            );

            // A send stopped on purpose has its notice on screen already, and gets no confirmation.
            if (controller.signal.aborted) {
                chunks.discard();

                return;
            }

            // The last deltas are on screen before the reply is marked finished or confirmed.
            chunks.flush();

            if (outcome === "failed") {
                throw new ChatError("The reply did not finish. Try again.");
            }

            // Only a reply relayed through its end marker is complete here. A steered reply is not: its text is only part of it
            // until the server's copy is read. Either way the server's copy is re-read until it is final.
            if (outcome === "finished" && !isSteered) {
                writeRows((current) => finishRow(current, assistantId));
            }

            addConfirmation({ holdsSend: outcome === "unconfirmed", messageId: started.messageId, steers: steerCount, threadId: started.threadId });

            AccessibilityInfo.announceForAccessibility("Reply finished");
        };
        const recover = (error_: unknown) => {
            // A send sign-out stopped belongs to the account that left: its prompt is not kept, and sign-out clears the list.
            if (sendSession.isSignedOut()) {
                writeRows((current) => withoutUnsentRows(current, [userId, assistantId]));

                return;
            }

            // A resend of a new chat's send names no thread, yet the server refuses it for the chat the first try saved into: that chat
            // cannot take the prompt either, so it is dropped, not given back.
            const isSavedChatGone = error_ instanceof ChatError && error_.code === SAVED_CHAT_GONE_CODE;

            if (isSavedChatGone || (target === undefined && isThreadRefusal(error_))) {
                const notice = isSavedChatGone ? error_.message : REFUSED_MESSAGE;

                writeRows((current) => withoutUnsentRows(current, [userId, assistantId]));
                returnedPrompts.remove(recordId);
                setError(notice);

                // TalkBack does not read the alert line by itself: the refusal is said, as the failures of a send are.
                announceWhenShown(notice);

                return;
            }

            // The server will not take a start into this chat: the cleanup of a refused read, not a prompt to resend.
            if (target !== undefined && isThreadRefusal(error_)) {
                writeRows((current) => withoutUnsentRows(current, [userId, assistantId]));
                showRefused(target);
                // A read's refusal drops the chat's saved copy itself; this one was learned from a send, and nothing of the chat may stay to reopen.
                settleQuietly(cache?.forgetThreads([target]));

                return;
            }

            // Another screen saw this chat refused: the prompt is not given back, and the person is told why, not left with a silent gap.
            if (isRefused.current || returnedPrompts.isRefused(chatKey)) {
                writeRows((current) => withoutUnsentRows(current, [userId, assistantId]));
                returnedPrompts.remove(recordId);
                setError(REFUSED_MESSAGE);

                // TalkBack does not read the alert line by itself: the refusal is said, as the failures of a send are.
                announceWhenShown(REFUSED_MESSAGE);

                return;
            }

            const hasEarlierTry = resent?.mayHaveBeenSent === true || progress.mayHaveSaved;

            settleFailedSend({
                chat: chatKey,
                clientMessageId,
                error: error_,
                hasEarlierTry,
                id: recordId,
                ids: { assistant: assistantId, user: userId },
                isAborted: tries.signal.aborted,
                stage: progress.stage,
            });

            // The failure is on the item, which a screen reader does not reach by itself: say where it is.
            // Only a chat on screen says where its Resend and Discard are: a hidden one has no such controls in view.
            if (!controller.signal.aborted && isFocusedRef.current && failedSendOutcome(progress.stage) !== "accepted") {
                AccessibilityInfo.announceForAccessibility(failedSendAnnouncement(error_, progress.stage, hasEarlierTry && !isFileGone(error_)));
            }

            // A failure that kept its prompt says why on the item; the notice is for one that has no item (the reply failed).
            if (!controller.signal.aborted && failedSendOutcome(progress.stage) === "accepted") {
                setError(failedSendMessage(error_, progress.stage));
            }
        };

        await withFinally(
            async () => {
                await withCatch(deliver, recover);
            },
            () => {
                sendSession.end();
                returnedPrompts.endSend(recordId);
                showHeld(false);
                setSending(false);
            },
        );
    };

    const jump = useMessageJump({ announce: announceWhenShown, isLoadingOlder, listRef, loadOlder, readHistory });

    // The last known geometry of the list. The end is recomputed whenever any of it changes, not only on a scroll.
    const metrics = useRef({ contentHeight: 0, layoutHeight: 0, offsetY: 0 });
    const updateIsAtEnd = () => {
        setIsAtEnd(isScrolledToEnd(metrics.current));
    };

    const onListScroll = (event: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;

        metrics.current = { contentHeight: contentSize.height, layoutHeight: layoutMeasurement.height, offsetY: contentOffset.y };
        updateIsAtEnd();
        jump.scrolled();
    };

    const olderHeader
        = canLoadOlder
            ? (
            <Pressable
                accessibilityRole="button"
                accessibilityState={{ busy: isLoadingOlder, disabled: isLoadingOlder }}
                disabled={isLoadingOlder}
                onPress={() => settleQuietly(loadOlder())}
                style={{ padding: 12 }}
            >
                <Text style={{ textAlign: "center" }}>{isLoadingOlder ? "Loading older messages..." : "Load older messages"}</Text>
            </Pressable>
            )
            : undefined;

    /** Opens the system share sheet. Cancelling resolves normally, so a rejection is a failure to open it. */
    // Stable, so a memoised row is not re-rendered for a new handler.
    const shareRow = useCallback(async (text: string): Promise<void> => {
        try {
            await Share.share({ message: text });
            setError(withoutShareFailure);
        } catch (shareError) {
            console.warn("Could not open the share sheet.", shareError);
            setError(withShareFailure);
            // The message on screen can be out of view when the sheet fails: a screen reader needs the announcement.
            AccessibilityInfo.announceForAccessibility(SHARE_FAILED_MESSAGE);
        }
    }, []);
    const shownRows = useRestoredOwnText(rows, restoreOwnTexts);
    // Stable, so a memoised row is not re-rendered for a new handler.
    const openFile = useCallback(async (file: ChatFile) => await openThreadFile(threadId ?? routeThreadId, file, () => isFocusedRef.current && !isRefused.current), [routeThreadId, threadId]);
    const openChanges = useCallback(
        (opened: OpenedDiff) => {
            agentPatches.open(opened);
            router.push("/agent-changes");
        },
        [router],
    );
    const renderRow = useCallback(
        (info: { item: Row }) => <MessageRowView onOpenChanges={openChanges} onOpenFile={openFile} onShare={shareRow} row={info.item} />,
        [openChanges, openFile, shareRow],
    );

    // The home indicator's inset, which the open keyboard already covers.
    const safeBottom = keyboardShown ? 0 : insets.bottom;
    // Over every row: worked out again only when the rows change, not on each keystroke, scroll or layout.
    const syncedAt = useMemo(() => newestSyncedAt(rows), [rows]);

    // The control and its hint say why sending waits, so it is not announced as available while a reply is held.
    const composerControl = controlWhile(isUploading, composer);
    const sendReason = sendControl.reason ?? host.block ?? (isAwaitingReply ? AWAIT_REPLY_MESSAGE : composerControl.reason) ?? adding;
    const isSendBlocked = sending || sendControl.disabled || isAwaitingReply || host.block !== undefined || isUploading || adding !== undefined;
    // Nothing runs while the agent opens its session, so the row above the box is free to say so, with the way out of the wait.
    const opening = useHistoryLoad({ announce: announceWhenShown, cancelHeld, client: getClient, control: cancelControl, session: host.shown, text: hostText, threadId: readableThreadId });
    const composerStop = stopping.isRunning ? { control: cancelControl, isStopping: stopping.isStopping, onStop: () => settleQuietly(stopping.stop()) } : opening.stop;
    const stopNotice = stopping.notice ?? opening.notice;
    const suggestion = useSuggestedPrompt({
        client: getClient,
        isRunning: sending || stopping.isRunning,
        replyId: suggestibleReplyId(rows, { isChatRead: readChatId === chatKey, session: host.session }),
        threadId: readableThreadId,
    });
    // The composer's press passes an event, so it gets its own wrapper: only a returned prompt's Resend sends one.
    const sendComposed = () => sendWithAttachments({ adding, announce: announceWhenShown, attachments, draft, isBlocked: isSendBlocked, send });

    // Words added to the turn that runs ("Add to this turn"): the web's rules, the same send guard (the secrets review) as Send. After the control exists: it is judged again when an add runs.
    const addToTurn = useAddToTurn({
        announce: announceWhenShown,
        client: getClient,
        control: composerControl,
        draft,
        isStageRunning: stopping.hostStage === "running",
        isTurnRunning: stopping.isHost,
        post: async (input) =>
            await postAddToTurn({
                backendUrl: loadConfig().lunoraUrl,
                fetch,
                forget: () => steerWords.clear(),
                input,
                sessions: sendSessions,
                token: async () => await fetchAccessToken({ fetch, lunoraUrl: loadConfig().lunoraUrl, store: secureGrantStore }),
            }),
        text: hostText,
        threadId: readableThreadId,
    });

    // The comments on the agent's diffs, as one message beside the one in the box. They leave the draft when the server has it (`accepted`).
    const sendComments = (text: string) => {
        const replaced = diffComments.sending(chatKey, text);
        const item = replaced === undefined ? undefined : returnedPrompts.withPrompt(chatKey, replaced);

        if (item) {
            returnedPrompts.remove(item.id);
        }

        settleQuietly(send({ files: [], isComments: true, text }));
        // A jump that still runs would hold its own place over the end.
        jump.readerScrolled();
        settleQuietly(listRef.current?.scrollToEnd({ animated: false }));
    };

    // Deleted (or locked) elsewhere while it is open: the server is asked, since a sign-in that lapsed reads the same here. What it says is
    // gone leaves the phone, and the refusal that records clears this screen.
    const forgetIfGone = (goneId: string) => {
        settleQuietly(forgetGoneChats(getClient(), { cache, userId: accountId }, [goneId]));
    };

    // A chat put away from its title is done with: back to the list, and the next launch does not reopen it.
    const leavePutAway = () => {
        settleQuietly(accountId && threadId ? forgetLastThread({ threadId, userId: accountId }) : undefined);

        // The answer can come after the person left: then the screen in front is another one, and nothing closes it.
        if (!isFocusedRef.current) {
            return;
        }

        backToList(router);
    };

    return (
        <View onLayout={measureTopOffset} ref={rootRef} style={{ flex: 1 }}>
            <ChatHeader
                accountId={accountId}
                canWrite={!manageControl.disabled}
                client={getClient}
                onGone={forgetIfGone}
                onPutAway={leavePutAway}
                threadId={readableThreadId}
            />
            <HostCommitEntry accountId={accountId} canWrite={!manageControl.disabled} client={getClient} isHostChat={host.shown !== undefined} threadId={readableThreadId} />
            <OfflineBanner syncedAt={syncedAt} />
            {/* Keyed by the account too: another account's sign-in starts the link afresh, with none of the last one's answers. */}
            {threadId === undefined ? null : <BrowserLink key={`${accountId ?? "none"}:${threadId}`} threadId={threadId} />}
            <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={topOffset} style={{ flex: 1 }}>
                <View
                    onLayout={(event) => {
                        const { contentHeight, layoutHeight } = metrics.current;
                        const { height } = event.nativeEvent.layout;
                        // Without content there is no end to stay at.
                        // A jump that has just left the end is on its way elsewhere.
                        const wasAtEnd = contentHeight > 0 && layoutHeight > 0 && isScrolledToEnd(metrics.current) && !jump.isMoving();

                        // The message box opening with the keyboard, or closing, changes this room: a list that was at its end stays there. Its offset
                        // is set to the end it is moving to, so a second change right behind the first (box, then keyboard) still counts as at the end.
                        if (wasAtEnd && height !== layoutHeight) {
                            settleQuietly(listRef.current?.scrollToEnd({ animated: false }));
                            metrics.current = { ...metrics.current, offsetY: Math.max(0, contentHeight - height) };
                        }

                        metrics.current = { ...metrics.current, layoutHeight: height };
                        updateIsAtEnd();
                        setHasJumpRoom(height >= JUMP_CONTROLS_ROOM);
                    }}
                    style={{ flex: 1 }}
                >
                    <LegendList
                        data={shownRows}
                        estimatedItemSize={72}
                        keyExtractor={rowKey}
                        ListFooterComponent={(
                            <HostTurnView
                                announce={announceWhenShown}
                                client={getClient}
                                isPaused={!isFocused || !isAppActive}
                                lastRowId={rows.findLast((row) => row.status !== "local")?.id}
                                session={host.shown}
                                stage={stopping.hostStage}
                                streamId={stopping.hostStreamId}
                                text={hostText}
                            />
                          )}
                        ListHeaderComponent={olderHeader}
                        // What is being read stays where it is while older messages come in above it.
                        maintainVisibleContentPosition
                        onContentSizeChange={(_width, height) => {
                            metrics.current = { ...metrics.current, contentHeight: height };
                            updateIsAtEnd();
                        }}
                        onScroll={onListScroll}
                        onScrollBeginDrag={jump.readerScrolled}
                        onScrollToTop={jump.readerScrolled}
                        ref={listRef}
                        renderItem={renderRow}
                    />
                    {hasJumpRoom
                        ? (
                        <JumpControls
                            canLoadOlder={canLoadOlder}
                            isAtEnd={isAtEnd}
                            isLoadingOlder={isLoadingOlder}
                            isStreaming={sending || stopping.isHost}
                            isWorking={sending}
                            jump={jump}
                            key={threadId ?? NEW_THREAD}
                            onLoadOlder={() => settleQuietly(loadOlder())}
                            rows={shownRows}
                        />
                        )
                        : null}
                </View>
                {error
                    ? (
                    <Text accessibilityRole="alert" style={{ color: COLORS.error, padding: 12 }}>
                        {error}
                    </Text>
                    )
                    : null}
                {stopNotice
                    ? (
                    <Text accessibilityRole="alert" style={{ color: COLORS.error, padding: 12 }}>
                        {stopNotice}
                    </Text>
                    )
                    : null}
                <SubAgentQuestions key={threadId ?? "new"} threadId={threadId} />
                <ReturnedPromptList
                    isResendBlocked={isSendBlocked}
                    items={returned}
                    kept={kept}
                    onDiscard={(id) => returnedPrompts.remove(id)}
                    onRemoveFiles={(id) => returnedPrompts.removeFiles(id, FILES_REMOVED_MESSAGE)}
                    onResend={(item) => send(item)}
                    resending={resending}
                />
                <HostQuestionList
                    agent={hostQuestionText().agentFallback}
                    canWrite={!answerControl.disabled}
                    client={getClient}
                    enabled={stopping.isHost}
                    text={hostQuestionText()}
                    threadId={readableThreadId}
                />
                <HostPermissionList
                    announce={announceWhenShown}
                    canWrite={!answerControl.disabled}
                    client={getClient}
                    enabled={stopping.isHost}
                    text={hostPermissionText()}
                    threadId={readableThreadId}
                />
                <HostBar
                    isContinueDisabled={isSendBlocked}
                    isStale={sendControl.disabled}
                    onContinue={() => settleQuietly(send({ files: [], isFixed: true, text: hostText.continuePrompt }))}
                    session={host.shown}
                    text={hostText}
                />
                <RunGroup
                    announce={announceWhenShown}
                    client={getClient}
                    isStopDisabled={cancelControl.disabled}
                    onOpen={(target) => router.push(`/chat/${target}`)}
                    session={host.shown}
                    text={hostText}
                    threadId={readableThreadId}
                />
                <CommentsDraft
                    chat={chatKey}
                    comments={diffComments}
                    isBlocked={isSendBlocked}
                    isShown={isFocused}
                    onSend={sendComments}
                    reason={sendReason}
                    session={host.session}
                />
                <AttachmentChips attachments={attachments} />
                <AddedToTurnNotice
                    notice={addToTurn.notice}
                    onDismissNotice={addToTurn.dismissNotice}
                    onDismissReturned={addToTurn.dismissReturned}
                    onPutBack={addToTurn.putBack}
                    returned={addToTurn.returned}
                    text={hostText}
                />
                <ChatComposer
                    addToTurn={addToTurn.composerAction()}
                    attach={attachControlOf({ isDisabled: composerControl.disabled || adding !== undefined, onPick: addFiles, session: host.session, threadId })}
                    client={getClient}
                    control={composerControl}
                    draft={draft}
                    hasFiles={attached.length > 0}
                    inFlightWords={addToTurn.inFlight}
                    isSendBlocked={isSendBlocked}
                    isShown={isFocused}
                    onAddAfterReview={() => settleQuietly(addToTurn.add())}
                    onSend={() => settleQuietly(addToTurn.sendOrAdd(sendComposed))}
                    safeBottom={safeBottom}
                    savedDraft={savedDraft}
                    sendReason={sendReason}
                    stop={composerStop}
                    suggestion={suggestion}
                />
            </KeyboardAvoidingView>
        </View>
    );
};

/** Keyed by the signed-in account, so one account's messages never stay in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function ChatScreen() {
    const { user } = useAuth();

    return <Chat key={user?.id ?? "none"} />;
}
