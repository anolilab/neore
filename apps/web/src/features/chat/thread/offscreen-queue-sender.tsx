"use client";

/**
 * The tab-wide sender of a queue: sends what the person queued behind a running reply in THIS visit, once that reply ends, while
 * the chat is not on screen (they opened another chat, or another page of the app). Without it nothing would go: the queue is
 * drained only by its chat's mounted composer (`composer-prompt-queue.tsx`).
 *
 * - Only this visit's messages (`this-visit-queue.ts`). A queue back from storage after a reload, or made in another tab, waits.
 * - Only a chat whose composer is NOT mounted (`queue-runner-registry.ts`), asked again after every await: the composer keeps
 *   sending for a chat on screen, and one sender per chat is what keeps a message from going twice.
 * - Sends through the composer's own send (`runSendMessage`, `background`): the same body, the same checks, nothing of the
 *   composer touched. What it cannot send correctly stays queued (`offscreen-queue.ts`).
 * - A send that does not start puts the message back at the head, with the id it had, and pauses the queue, as a mounted
 *   runner does for a refused send; a reply that ended in an error pauses it too. The person finds the chips, paused, on return.
 * - Watches at most `MAX_WATCHED_THREADS` chats, each with one live subscription (its active stream).
 *
 * A message that goes out is an ordinary one: it is in the chat, as sent, when the person returns. No notice is shown for it.
 */

import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { resolveRetiredModelId } from "@neore/ai/models";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { shardOptionsFor, withUnlockProof } from "@neore/client-runtime";
import type { QueryClient } from "@tanstack/react-query";
import { useIsMutating, useQueries, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";

import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import type { ThreadRow } from "@/features/chat/core/context/chat-context-types";
import type { SendMessageEnv } from "@/features/chat/core/context/send-message";
import { runSendMessage } from "@/features/chat/core/context/send-message";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { useQueueEditStore } from "@/features/chat/core/stores/queue-edit-store";
import { isQueueRunnerMounted, useQueueRunnerRegistry } from "@/features/chat/core/stores/queue-runner-registry";
import { isThisVisit } from "@/features/chat/core/stores/this-visit-queue";
import { createReadinessGate } from "@/features/chat/core/utils/readiness-gate";
import { isSendStarting, subscribeSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { useConnectionView } from "@/features/connection/hooks/use-connection";
import { useCRPC, useLunora } from "@/lib/lunora/crpc";

import { permissionModeSaveKey } from "./composer-permission-mode";
import type { OffscreenThread, ReplyWatch } from "./offscreen-queue";
import { advanceWatch, decideOffscreenSend, isOffscreenCandidate, MAX_WATCHED_THREADS } from "./offscreen-queue";
import { createOffscreenSender, STILL_RUNNING_RETRY_MS } from "./offscreen-queue-send";

const nothing = (): void => {};
const noText = (): string => "";

/** What the sender reads at the time it acts, not what an earlier render held. */
interface Live {
    anonymous: boolean;
    crpc: ReturnType<typeof useCRPC>;
    language: string;
    lunora: ReturnType<typeof useLunora>;
    mustSignIn: boolean;
    navigate: ReturnType<typeof useNavigate>;
    offline: boolean;
    pinnedGoalAllowed: boolean;
    queryClient: QueryClient;
    refetchSession: () => unknown;
}

/** The ids of the chats whose queue the sender could send for, oldest first: a message of this visit at the head, not paused. */
const selectCandidates = (queues: ReturnType<typeof usePromptQueueStore.getState>["queues"]): string =>
    Object.entries(queues)
        .filter(([, queue]) => isOffscreenCandidate(queue, isThisVisit))
        .map(([threadId]) => threadId)
        .join(" ");

const streamState = (data: unknown): string => {
    if (data === undefined) {
        return "loading";
    }

    return data === null ? "none" : "running";
};

/** The decision's inputs, read live from the stores: asked before the chat's row is read and again after. */
const decideNow = (live: Live, threadId: string, thread: OffscreenThread | null | undefined) => {
    const queue = usePromptQueueStore.getState().queues[threadId];
    const head = queue?.items[0];
    const edit = useQueueEditStore.getState().editing[threadId];

    return decideOffscreenSend({
        anonymous: live.anonymous,
        composerMode: useModelStore.getState().getComposerMode(threadId),
        composerMounted: isQueueRunnerMounted(threadId),
        editing: head !== undefined && edit?.id === head.id,
        head,
        isThisVisit: head !== undefined && isThisVisit(head.id),
        modeSaving: live.queryClient.isMutating({ exact: true, mutationKey: permissionModeSaveKey(threadId) }) > 0,
        mustSignIn: live.mustSignIn,
        offline: live.offline,
        paused: queue?.paused === true,
        sending: isSendStarting(threadId),
        thread,
    });
};

/**
 * What a send needs of a chat's provider, with the composer's own state left out: nothing here is the chat on screen's. A background
 * send is a text turn through the gateway, so no media kick-off, browser-local model or new-chat setting is wanted, and every setter
 * of the chat's view is a no-op: the outcome carries what happened.
 */
const buildEnv = (live: Live, threadId: string, thread: ThreadRow): SendMessageEnv => {
    return {
        authGate: createReadinessGate(true),
        authHeader: (): Record<string, string> => {
            const bearer = live.lunora.getAuthToken();

            return bearer ? { Authorization: `Bearer ${bearer}` } : {};
        },
        crpc: live.crpc,
        defaultLanguage: live.language || (typeof navigator === "undefined" || !navigator.language ? "en-US" : navigator.language),
        getChangedSettings: () => null,
        getPendingSettingsFromStore: () => null,
        handleError: nothing,
        isMountedRef: { current: false },
        kickOffMedia: async () => {},
        localTarget: undefined,
        lunora: live.lunora,
        messagesRef: { current: [] },
        model: resolveRetiredModelId(thread.model || DEFAULT_CHAT_MODEL),
        navigate: live.navigate,
        newChatsTemporary: false,
        pinnedGoalAllowed: live.pinnedGoalAllowed,
        queryClient: live.queryClient,
        refetchSession: live.refetchSession,
        sendLocalTurn: async () => {},
        setError: nothing,
        setGatewayInfo: nothing,
        setIsRegenerating: nothing,
        setOptimisticMessages: nothing,
        setTransitioningMessage: nothing,
        startTurn: () => 0,
        streamingMessageRef: { current: null },
        texts: {
            bannedContent: noText,
            guestLinkEnded: noText,
            guestNoteAlreadySent: noText,
            guestNoteAsGoal: noText,
            guestNoteBeingSent: noText,
            guestNoteNeedsTextModel: noText,
            guestNoteNotLocal: noText,
            guestNoteNotSendable: noText,
            guestNoteSessionNotReady: noText,
            localImagesOnly: noText,
            mediaRunNotSent: noText,
            ownerRequestOpen: noText,
            paused: noText,
            sessionNotReady: noText,
        },
        threadDataRef: { current: thread },
        threadId,
        turnRef: { current: 0 },
    };
};

const OffscreenQueueSender: FC = () => {
    const crpc = useCRPC();
    const lunora = useLunora();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const offline = useConnectionView() === "offline";
    const { mustSignIn } = useInviteOnly();
    const impersonating = useImpersonating();
    const { data: sessionData, refetch: refetchSession } = useAuthSession();
    const { data: userSettings } = useUserSettings();
    const candidateKey = usePromptQueueStore((state) => selectCandidates(state.queues));
    const mounted = useQueueRunnerRegistry((state) => state.mounted);
    // What a held message waits for besides a reply's end: its editor closing, a permission-mode save settling.
    const editing = useQueueEditStore((state) => state.editing);
    const mutating = useIsMutating();
    // Another send of a chat has ended: a message held behind it is asked again.
    const [sendEnded, setSendEnded] = useState(0);
    // A chat whose row still said its reply runs: asked again shortly.
    const [retry, setRetry] = useState(0);

    // Chats off screen with a message to send, oldest first, as many as may be watched.
    const watched =
        candidateKey === ""
            ? []
            : candidateKey
                  .split(" ")
                  .filter((threadId) => (mounted[threadId] ?? 0) === 0)
                  .slice(0, MAX_WATCHED_THREADS);
    const watchedKey = watched.join(" ");

    // One live subscription each, no more: what tells the reply of a chat has ended without its provider.
    const streams = useQueries({
        queries: watched.map((threadId) => crpc.chat.streaming.getActiveStreamForThread.queryOptions({ threadId: threadId as Id<"threads"> })),
    });
    // `streams` is a new array every render: what the effect below reacts to is each answer.
    const streamsKey = streams.map((result) => `${String(result.dataUpdatedAt)}:${streamState(result.data)}`).join(" ");

    // Kept for the sender and the effect below, which read them when they act.
    const liveRef = useRef<Live | undefined>(undefined);
    const readRef = useRef({ streams, watched });
    const watchesRef = useRef(new Map<string, ReplyWatch>());
    const senderRef = useRef<ReturnType<typeof createOffscreenSender<ThreadRow>> | undefined>(undefined);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    useEffect(() => () => clearTimeout(retryTimerRef.current), []);

    useEffect(() => {
        liveRef.current = {
            anonymous: sessionData?.user?.isAnonymous === true,
            crpc,
            language: (userSettings?.language as string | undefined) ?? "",
            lunora,
            mustSignIn,
            navigate,
            offline,
            pinnedGoalAllowed: !impersonating,
            queryClient,
            refetchSession,
        };
        readRef.current = { streams, watched };
    });

    useEffect(() => subscribeSendStarting(() => setSendEnded((count) => count + 1)), []);

    // One sender for the life of the host: its one-look-per-chat guard must outlive a render.
    useEffect(() => {
        const live = (): Live => liveRef.current as Live;

        senderRef.current = createOffscreenSender<ThreadRow>({
            decide: (threadId, thread) => decideNow(live(), threadId, thread),
            onSending: (threadId) => {
                const watch = watchesRef.current.get(threadId);

                if (watch) {
                    // The answer in hand is from before this send: its reply has to be seen first.
                    watchesRef.current.set(threadId, { ...watch, hasSent: true, seenRunning: false });
                }
            },
            readThread: async (threadId) => {
                const args = { threadId: threadId as Id<"threads"> };

                return await live().lunora.query(api.chat.functions.getThread, withUnlockProof(args), shardOptionsFor(args));
            },
            retryLater: () => {
                clearTimeout(retryTimerRef.current);
                retryTimerRef.current = setTimeout(() => {
                    setRetry((count) => count + 1);
                }, STILL_RUNNING_RETRY_MS);
            },
            send: async (threadId, thread, head, overrides) =>
                await runSendMessage(buildEnv(live(), threadId, thread), head.text, head.attachments, {
                    background: true,
                    draftFrom: head.draftFrom,
                    ...overrides,
                }),
        });
    }, []);

    // A chat's reply has ended: its next message goes.
    useEffect(() => {
        const { streams: answers, watched: ids } = readRef.current;
        const now = Date.now();

        // A chat that is no longer watched (back on screen, emptied, paused) starts over if it is watched again.
        for (const threadId of watchesRef.current.keys()) {
            if (ids.includes(threadId)) {
                continue;
            }

            watchesRef.current.delete(threadId);
            senderRef.current?.forget(threadId);
        }

        for (const [index, threadId] of ids.entries()) {
            const before = watchesRef.current.get(threadId) ?? { hasSent: false, seenRunning: false, watchedSince: now };
            const answer = answers[index];
            const { ended, watch } = advanceWatch(before, { at: answer?.dataUpdatedAt ?? 0, stream: answer?.data });

            watchesRef.current.set(threadId, watch);

            if (ended) {
                void senderRef.current?.attempt(threadId);
            }
        }
    }, [editing, mutating, offline, retry, sendEnded, streamsKey, watchedKey]);

    return null;
};

export default OffscreenQueueSender;
