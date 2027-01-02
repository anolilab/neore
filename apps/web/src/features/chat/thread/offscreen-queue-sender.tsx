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
import { mapNavigatorLanguage } from "@/features/chat/core/utils/language-utilities";
import { createReadinessGate } from "@/features/chat/core/utils/readiness-gate";
import { isSendStarting, subscribeSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { useGoalComposer } from "@/features/chat/goal/goal-store";
import { draftGeneration, subscribeParkedModelStates } from "@/features/chat/split/composer-drafts";
import { useConnectionView } from "@/features/connection/hooks/use-connection";
import { useCRPC, useLunora } from "@/lib/lunora/crpc";

import { PERMISSION_MODE_SAVE_KEY, permissionModeSaveKey } from "./composer-permission-mode";
import type { OffscreenThread, ReplyWatch } from "./offscreen-queue";
import { advanceWatch, chatModelOf, decideOffscreenSend, isLastingHold, isOffscreenCandidate, MAX_WATCHED_THREADS } from "./offscreen-queue";
import { createOffscreenSender } from "./offscreen-queue-send";
import { readUnsentSettings } from "./offscreen-queue-unsent";

const nothing = (): void => {};
const NO_ENTRIES: ReadonlySet<string> = new Set();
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
    /** The signed-in person: the sender acts for the owner of a chat alone. */
    viewerId: string | undefined;
}

/**
 * The chats whose queue the sender could send for, oldest first, each with the message at its head ("thread:head"): a message of this
 * visit at the head, not paused. The head is part of the key so a hold that lasts only for that message ends with it.
 */
const selectCandidates = (queues: ReturnType<typeof usePromptQueueStore.getState>["queues"]): string =>
    Object.entries(queues)
        .filter(([, queue]) => isOffscreenCandidate(queue, isThisVisit))
        .map(([threadId, queue]) => `${threadId}:${queue.items[0]?.id ?? ""}`)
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
    const unsent = readUnsentSettings(threadId);

    return decideOffscreenSend({
        anonymous: live.anonymous,
        composerMode: useModelStore.getState().getComposerMode(threadId),
        composerMounted: isQueueRunnerMounted(threadId),
        editing: head !== undefined && edit?.id === head.id,
        goalArmed: useGoalComposer.getState().enabled,
        head,
        isThisVisit: head !== undefined && isThisVisit(head.id),
        modeSaving: live.queryClient.isMutating({ exact: true, mutationKey: permissionModeSaveKey(threadId) }) > 0,
        mustSignIn: live.mustSignIn,
        offline: live.offline,
        paused: queue?.paused === true,
        pickedModel: unsent.pickedModel,
        sending: isSendStarting(threadId),
        thread,
        unsentSettings: unsent.hasPendingSettings,
        viewerId: live.viewerId,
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
        defaultLanguage: live.language || (typeof navigator === "undefined" || !navigator.language ? "en-US" : mapNavigatorLanguage(navigator.language)),
        getChangedSettings: () => null,
        getPendingSettingsFromStore: () => null,
        handleError: nothing,
        isMountedRef: { current: false },
        kickOffMedia: async () => {},
        localTarget: undefined,
        lunora: live.lunora,
        messagesRef: { current: [] },
        model: chatModelOf(thread),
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
            localNoLines: noText,
            mediaRunNotSent: noText,
            messageIdReused: noText,
            ownerRequestOpen: noText,
            pageNotesRefused: noText,
            paused: noText,
            sendInProgress: noText,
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
    // What a held message waits for that no event of the queue tells: the goal armed on screen, the model store's unsent picks. A change
    // asks the held messages again.
    const goalArmed = useGoalComposer((state) => state.enabled);
    const unsentKey = useModelStore(
        (state) =>
            `${state.selectedModelThreadId ?? ""}:${state.selectedModel}:${String(state.userChangedModel)}:${String(state.pendingSettings !== undefined)}`,
    );
    // The same, for what a split view has parked under a chat while another pane has focus.
    const [parkedChanged, setParkedChanged] = useState(0);
    const mounted = useQueueRunnerRegistry((state) => state.mounted);
    // What a held message waits for besides a reply's end: its editor closing, a permission-mode save settling.
    const editing = useQueueEditStore((state) => state.editing);
    // Any chat's permission-mode save, and no other mutation of the app.
    const mutating = useIsMutating({ mutationKey: [PERMISSION_MODE_SAVE_KEY] });
    // Another send of a chat has ended: a message held behind it is asked again.
    const [sendEnded, setSendEnded] = useState(0);
    // A chat whose row still said its reply runs: asked again shortly.
    const [retry, setRetry] = useState(0);
    // The chats a lasting hold keeps the sender from, with the message at their head that it was found for ("thread:head"). They belong
    // to the session they were found in: a sign-out or an account switch (`draftGeneration`) ends them.
    const [lasting, setLasting] = useState<{ entries: ReadonlySet<string>; generation: number }>({ entries: new Set(), generation: draftGeneration() });
    const lastingEntries = lasting.generation === draftGeneration() ? lasting.entries : NO_ENTRIES;

    // Chats off screen with a message to send, oldest first, as many as may be watched.
    const watched = candidateKey
        .split(" ")
        .filter((entry) => entry !== "" && !lastingEntries.has(entry) && (mounted[entry.slice(0, entry.lastIndexOf(":"))] ?? 0) === 0)
        .map((entry) => entry.slice(0, entry.lastIndexOf(":")))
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
    // One timer and one deadline per chat: a long wait for one chat never replaces another's short one, and a wake that comes sooner
    // (a goal disarmed, a pick dropped) does not ask a chat again before its own wait is over.
    const retryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const notBeforeRef = useRef(new Map<string, number>());

    const scheduleRetry = (threadId: string, delayMs: number): void => {
        clearTimeout(retryTimersRef.current.get(threadId));
        notBeforeRef.current.set(threadId, Date.now() + delayMs);

        const timer = setTimeout(() => {
            retryTimersRef.current.delete(threadId);
            // The wait is over by the timer, not by the clock: a clock set back meanwhile must not leave the chat waiting for a time that has passed.
            notBeforeRef.current.delete(threadId);
            setRetry((count) => count + 1);
        }, delayMs);

        retryTimersRef.current.set(threadId, timer);
    };

    useEffect(() => {
        const timers = retryTimersRef.current;

        return () => {
            for (const timer of timers.values()) {
                clearTimeout(timer);
            }
        };
    }, []);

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
            viewerId: sessionData?.user?.id,
        };
        readRef.current = { streams, watched };
    });

    useEffect(
        () =>
            subscribeParkedModelStates(() => {
                setParkedChanged((count) => count + 1);
            }),
        [],
    );

    useEffect(
        () =>
            subscribeSendStarting(({ refused, threadId }) => {
                const watch = watchesRef.current.get(threadId);

                // A send into the chat has gone out, the sender's or the composer's that was leaving: a reply is starting, and the stream
                // answer in hand is from before it. Not a refused one, which starts none.
                if (watch && !refused) {
                    watchesRef.current.set(threadId, { ...watch, hasSent: true, seenRunning: false });
                }

                setSendEnded((count) => count + 1);
            }),
        [],
    );

    // One sender for the life of the host: its one-look-per-chat guard must outlive a render.
    useEffect(() => {
        const live = (): Live => {
            if (liveRef.current === undefined) {
                throw new Error("The tab-wide sender acted before its first render");
            }

            return liveRef.current;
        };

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
            retryLater: scheduleRetry,
            session: () => draftGeneration(),
            send: async (threadId, thread, head, overrides) =>
                await runSendMessage(buildEnv(live(), threadId, thread), head.text, head.attachments, {
                    background: true,
                    // Its queue id: a send whose answer was lost (the deadline) and is sent again from the queue is the same message.
                    clientMessageId: head.id,
                    draftFrom: head.draftFrom,
                    // Still taken in by an earlier send of it: back in the queue under its id (below), not an error.
                    keepWhenInProgress: true,
                    linesOf: head.linesOf,
                    ...overrides,
                }),
        });
    }, []);

    // A chat's reply has ended: its next message goes. A hold that lasts as long as the message does keeps the chat from being watched.
    const sendFor = async (threadId: string): Promise<void> => {
        const held = await senderRef.current?.attempt(threadId);
        const head = usePromptQueueStore.getState().queues[threadId]?.items[0]?.id;

        // Without a signed-in person nothing is known of whose chat it is: the hold is not a lasting one.
        const isUnknownOwner = held?.kind === "wait" && held.reason === "not-owner" && liveRef.current?.viewerId === undefined;

        if (held?.kind === "wait" && isLastingHold(held.reason) && head !== undefined && !isUnknownOwner) {
            setLasting((previous) => {
                const generation = draftGeneration();

                return { entries: new Set(previous.generation === generation ? previous.entries : []).add(`${threadId}:${head}`), generation };
            });
        }
    };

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
            clearTimeout(retryTimersRef.current.get(threadId));
            retryTimersRef.current.delete(threadId);
            notBeforeRef.current.delete(threadId);
        }

        for (const [index, threadId] of ids.entries()) {
            const before = watchesRef.current.get(threadId) ?? { hasSent: false, seenRunning: false, watchedSince: now };
            const answer = answers[index];
            const { ended, newReply, watch } = advanceWatch(before, { at: answer?.dataUpdatedAt ?? 0, stream: answer?.data });

            watchesRef.current.set(threadId, watch);

            // A new reply running (a "Run until done" chat runs round after round, its row `running` between them): the counts of
            // asking again start over.
            if (newReply) {
                senderRef.current?.forget(threadId);
                notBeforeRef.current.delete(threadId);
            }

            if (ended && (notBeforeRef.current.get(threadId) ?? 0) <= Date.now()) {
                void sendFor(threadId);
            }
        }
    }, [editing, goalArmed, mustSignIn, mutating, offline, parkedChanged, retry, sendEnded, streamsKey, unsentKey, watchedKey]);

    return null;
};

export default OffscreenQueueSender;
