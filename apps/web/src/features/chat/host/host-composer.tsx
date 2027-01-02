"use client";

/**
 * The composer of a thread a coding agent runs on the user's own computer (acp-agent-host.md §3, §4.4, §4.6).
 * Everything here is a request to that computer, not a cloud run: the message goes to `POST /hosts/send`, Stop and
 * the permission answers are procedures that queue signed commands, and what the agent is doing is read from the
 * thread's stream like any other viewer's. Chat text never answers a permission request: only the buttons do, and
 * only with an option the agent itself offered, allow once or decline.
 */

import { useLingui } from "@lingui/react/macro";
import { capabilityOf, followUpControl, isAvailable } from "@neore/ai/capabilities";
import { findHiddenText, stripHiddenText } from "@neore/ai/utils";
import type { Id } from "@neore/backend/dataModel";
import type { HostSendError, SteerVerdict } from "@neore/client-runtime";
import { appendParagraph, MAX_HOST_PROMPT_CHARS, useUnlockProof, withoutParagraph, withoutSentPrefix } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { StatusMessage } from "@neore/ui/components/status-message";
import cn from "@neore/ui/utils/cn";
import { ArrowUpIcon, CircleNotchIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC, KeyboardEvent } from "react";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { allowPromptQueueRestore, selectThreadQueue, usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { onComposerRestore } from "@/features/chat/core/utils/composer-restore";
import { cleanPromptText } from "@/features/chat/core/utils/prompt-queue";
import { useRetireWords } from "@/features/chat/fan-out/use-retire-words";
import { isMaskedMessage } from "@/features/chat/files/file-quote";
import { useFileQuoteMessages } from "@/features/chat/files/use-file-quote-messages";
import { isForkAttempt, isForkCommand } from "@/features/chat/fork/fork-logic";
import useMoveCopy from "@/features/chat/move/move-copy";
import { isMoving, moveMarkerOf } from "@/features/chat/move/move-plan";
import RequestKeys from "@/features/chat/requests/request-keys";
import { isWorkerDraftOwn, isWorkerDraftTyped, peekWorkerDraft, saveWorkerDraft } from "@/features/chat/split/composer-drafts";
import {
    beginDirectSend,
    directSendOf,
    refuseDirectSend,
    returnDirectSend,
    settleDirectSend,
    useMayBeTaken,
    useReturnedSends,
    withReturned,
} from "@/features/chat/split/direct-sends";
import { useKeptBoxDraft } from "@/features/chat/split/use-kept-box-draft";
import { FoldAway } from "@/features/chat/thread/composer-fold";
import { useComposerPrefill } from "@/features/chat/thread/composer-prefill";
import { COMPOSER_CARD, COMPOSER_ROUND_CONTROL, COMPOSER_STRIP, COMPOSER_TRAY, ComposerRunning } from "@/features/chat/thread/composer-tray";
import ContextUsageMeter from "@/features/chat/thread/context-usage-meter";
import { useComposerPageNotes } from "@/features/chat/thread/use-page-notes";
import DeviceLoadWarnings from "@/features/devices/components/device-load-warnings";
import { isHeldSendAndNextKeyRepeat } from "@/features/keyboard/lib/send-and-next-binding";
import isImeKey from "@/lib/is-ime-key";
import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";

import { agentName as agentNameOf } from "./agent-name";
import DiffCommentsDraft from "./diff-comments-draft";
import { caretAfterRemoval } from "./host-caret";
import HostClone from "./host-clone";
import HostContextRow from "./host-context-row";
import HostFileOverlap from "./host-file-overlap";
import HostFork from "./host-fork";
import { agentAdvertisesFork, hostForkRefusal } from "./host-fork-command";
import { exceedsRawInputLimit } from "./host-input";
import HostOptions from "./host-options";
import { draftHostPageNotes } from "./host-page-notes";
import type { PendingRequest, PermissionAnswer } from "./host-permission-card";
import PermissionRequestCard from "./host-permission-card";
import HostQuestions from "./host-questions";
import type { HostHold, HostQueueEffect, HostQueueEvent, HostQueueState } from "./host-queue";
import {
    canEditQueued,
    canInterruptAndSend,
    canSendQueueHead,
    holdsDrainLock,
    INITIAL_HOST_QUEUE,
    isTurnLive,
    sendNowAction,
    shouldQueueMessage,
    stepHostQueue,
    waitDeadline,
} from "./host-queue";
import HostQuoteChips from "./host-quote-chips";
import type { AddedQuote, HostQuote } from "./host-quotes";
import { addHostQuote, composeHostPrompt, quotedBlock, withLinesAsChips } from "./host-quotes";
import HostSecretRequest from "./host-secret-request";
import { sendHostMessage } from "./host-send";
import useHostSendErrorMessages from "./host-send-errors";
import HostSignIn, { useHostSignIn } from "./host-sign-in";
import type { AgentCommand } from "./host-slash";
import { insertCommand, matchingCommands, slashAtCursor } from "./host-slash";
import { planChangesWords, usePlanChanges } from "./plan-changes";
import { formatReportedCost } from "./reported-cost";
import { addToTurn, dropSteer, forgetOtherSteerAttempts, hasSteerAttempt, heldSteerWords, mergeReturnedSteers, returnSteer, useSteers } from "./steer-attempts";
import { SteerWatcher } from "./steer-watcher";
import { holdHostQueue, onQueueHeld, queueHoldsOf, stopHostChat } from "./stop-host-chat";
import { useHostBox } from "./use-host-box";
import usePlanChangeCards from "./use-plan-changes";

/** Whether this build has a domain for shared previews (`host-preview-entry.ts`). Written into the build, so without one their code is never asked for. */
const HAS_PREVIEWS = Boolean(import.meta.env.VITE_PREVIEW_DOMAIN);

/** A server of that computer the person shares with their other devices. */
const HostPreview = lazy(() => import("./host-preview"));
const RunGroup = lazy(() => import("@/features/chat/fan-out/run-group"));

/** A command of the `/` menu: the agent's own, or the app's `/fork` (`builtin`), which the agent did not list. */
type MenuCommand = AgentCommand & { builtin?: boolean };

/** One message on its way out, as the box was when it was pressed. A queued one and Continue come from no box and have no `draft`. */
interface Outgoing {
    /** The editable text of the box it came from. */
    draft?: string;
    /** The pull request whose lines a queued one held (`QueuedPrompt.linesOf`). */
    linesOf?: string;
    /** Nothing but what the person typed, and commands they picked, is in it. */
    own?: boolean;
    /** What the agent gets: the quotes, then the text. */
    prompt: string;
    /** The ids of the quote chips it carries: they go with the text. */
    quotes?: ReadonlyArray<string>;
    /** The person typed all of it. */
    typed?: boolean;
}

/** The keys the open `/` menu takes for itself. */
const SLASH_KEYS: ReadonlySet<string> = new Set(["ArrowDown", "ArrowUp", "Enter", "Escape", "Tab"]);

/** The caret of the textarea: the end a selection moves from. A forward selection leaves it at the end, a backward one at the start. */
const caretOf = (element: HTMLTextAreaElement): number => (element.selectionDirection === "backward" ? element.selectionStart : element.selectionEnd);

/** How the last turn ended when the person should be offered a way on. */
const CONTINUABLE: ReadonlySet<string> = new Set(["interrupted", "timeout"]);

/**
 * Refusals the backend answers before it looks for an earlier send under the same id (`acp/send.ts`): they say nothing of
 * whether an earlier try was taken. Every other refusal comes after that check, so the id was never taken.
 */
const BEFORE_REPEAT_CHECK: ReadonlySet<string> = new Set(["malformed", "not_authenticated", "not_configured", "not_found", "too_large"]);

/**
 * How long the queue waits for an event that may never come: an accepted send's turn showing on the session, or the end of
 * a turn whose stop was confirmed. Past it the queue pauses for the person (or, for a confirmed stop, goes on), so a missing
 * event cannot hold the queue for good.
 */
const WAIT_DEADLINE_MS = 5000;

/** How long a refusal that passes by itself holds the queue before the session is read again. */
const HOLD_MS = 2500;

/** Whether a send under the queued message's id may have been taken (`QueuedPrompt.tried`). */
const isTried = (threadId: string, id: string): boolean =>
    usePromptQueueStore.getState().queues[threadId]?.items.some((item) => item.id === id && item.tried === true) === true;

/** Whether a queued message is still waiting in its thread's queue, read from the store rather than from the render that sent it. */
const stillQueued = (threadId: string, id: string): boolean => usePromptQueueStore.getState().queues[threadId]?.items.some((item) => item.id === id) ?? false;

/**
 * Tabs that show one thread share a drain lock, so only one of them sends the head of the queue at a time. The lock is held
 * until the send's turn has started (or the hold ends), so a tab that gets the lock next finds the turn running and waits,
 * instead of being refused as `turn_running` and pausing its queue. Where the browser has no Web Locks, each tab sends alone.
 */
const drainLockName = (threadId: string): string => `neore-host-queue:${threadId}`;

/**
 * The hold a granted drain keeps on the lock, by the composer that took it (its scope's signal): resolved once its send's
 * turn has started, or its send failed. Only that composer releases it.
 */
const drainHolds = new Map<AbortSignal, () => void>();

const releaseDrainHold = (owner: AbortSignal | undefined): void => {
    if (owner === undefined) {
        return;
    }

    const release = drainHolds.get(owner);

    drainHolds.delete(owner);
    release?.();
};

/** Sends the queue's head once this tab holds the thread's drain lock, and only if it may still send then. */
const sendUnderDrainLock = (threadId: string, signal: AbortSignal, mayStart: () => Promise<boolean>, start: () => Promise<void>): void => {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;

    if (locks === undefined) {
        void start();

        return;
    }

    // A request still waiting when its composer goes away is dropped: the state it would send from is no longer shown.
    void locks
        .request(drainLockName(threadId), { signal }, async () => {
            // The gates may have moved while this tab waited for the lock: the other tab's turn may already be running.
            if (!(await mayStart())) {
                return;
            }

            await new Promise<void>((resolve) => {
                drainHolds.set(signal, resolve);
                void start();
            });
        })
        .catch(async (error: unknown) => {
            // An aborted request is a composer that went away. A refused one (the browser exposes locks but will not grant this
            // one) falls back to sending alone, as without Web Locks, rather than leaving the queue waiting in silence.
            if (!(error instanceof DOMException && error.name === "AbortError") && !signal.aborted && (await mayStart())) {
                void start();
            }
        });
};

const HostComposerForThread: FC<{ className?: string; threadId: string }> = ({ className, threadId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const id = threadId as Id<"threads">;
    // The account the box's draft, and a queue whose tab closed, are kept for.
    const { data: sessionData } = useAuthSession();
    // The text a new chat's draft brought along when this host chat was started from it (`peekWorkerDraft`, kept by thread id),
    // taken once: the box starts with it, and the hand-over is spent.
    const [{ quotes: seedQuotes, text: seed }] = useState(() => withLinesAsChips(peekWorkerDraft(threadId) ?? ""));
    const [isSeedTyped] = useState(() => isWorkerDraftTyped(threadId));
    const [isSeedOwn] = useState(() => isWorkerDraftOwn(threadId));
    const { box, text } = useHostBox({ isOwn: isSeedOwn, isTyped: isSeedTyped, text: seed });
    const [cursor, setCursor] = useState(seed.length);
    const [activeIndex, setActiveIndex] = useState(0);
    // The text an Escape closed the menu for: any edit reopens it.
    const [closedFor, setClosedFor] = useState<{ start: number; text: string } | undefined>(undefined);
    // The menu belongs to the draft being typed in: leaving the box closes it, as Escape does.
    const [focused, setFocused] = useState(false);
    // The confirmation of `/fork`, the same dialog as the "Fork here" button's.
    const [forkOpen, setForkOpen] = useState(false);
    const pendingCursor = useRef<number | undefined>(undefined);
    const list = useRef<HTMLUListElement>(null);
    const listId = useId();
    // Set when a paste was refused, so the field keeps saying why until the next accepted edit (the toast fades).
    const [refusedPaste, setRefusedPaste] = useState(false);
    // Counts the refusals, so a send clears only those that came before it, not one made while it was in flight.
    const refusals = useRef(0);
    // The quotes beside the box (`host-quotes.ts`): they go into the prompt ahead of the typed text. The ref is the truth, written
    // synchronously like the box's text, so a quote added while a send is finishing is not lost to a render.
    const [quotes, setQuotes] = useState<HostQuote[]>(seedQuotes);
    const quotesRef = useRef<HostQuote[]>(seedQuotes);
    const changeQuotes = (next: HostQuote[]) => {
        quotesRef.current = next;
        setQuotes(next);
    };
    /** Whether the person typed all of what a send from the box carries: a quote or a named prompt beside it is not their typing. */
    const isAllTyped = (): boolean => box.isTyped() && quotesRef.current.length === 0;
    const isAllOwn = (): boolean => box.isOwn() && quotesRef.current.length === 0;
    /** Takes out the chips a send carried (by id): a chip added while it was in flight stays. */
    const dropQuotes = (ids: ReadonlyArray<string>) => {
        if (ids.length > 0) {
            changeQuotes(quotesRef.current.filter((quote) => !ids.includes(quote.id)));
        }
    };
    // The fix prompts added while a direct send runs (`null` when none runs): they were not sent, so they outlast it.
    const prefillsDuringSend = useRef<string[] | null>(null);
    // What a direct send that is running carries: the box is not kept with it when the thread is left, or it would be sent twice.
    const directSend = useRef<{ draft: string; quotes: ReadonlyArray<string> } | undefined>(undefined);

    // A direct send whose answer was lost may be the turn running now.
    const directMayBeTaken = useMayBeTaken(threadId);
    const {
        data: session,
        dataUpdatedAt: sessionAt,
        isError: sessionFailed,
        isFetchedAfterMount: sessionFetched,
        refetch: refetchSession,
    } = useQuery(crpc.acp.functions.getHostSession.queryOptions({ threadId }));
    // The computer this chat runs on is older than the backend still serves (`updateRequired`, the floor the refusal uses): said before a send
    // is refused, not after. Read like the Devices page reads it; no computer found, or none reported, is not a skew.
    const {
        data: devices,
        dataUpdatedAt: devicesAt,
        isError: devicesFailed,
        isFetchedAfterMount: devicesFetched,
        refetch: refetchDevices,
    } = useQuery(crpc.devices.functions.listDevices.queryOptions({}));
    const sessionDevice = session ? devices?.find((device) => device._id === session.deviceId) : undefined;
    const computerOutdated = sessionDevice?.updateRequired === true;
    // A locked chat answers its stream query only with the passcode proof, so the proof goes with it; otherwise a turn that
    // is running reads as idle and the queue retries against it.
    const unlockProof = useUnlockProof(threadId);
    const {
        data: live,
        dataUpdatedAt: liveAt,
        isError: liveFailed,
        isFetchedAfterMount: liveFetched,
        refetch: refetchLive,
    } = useQuery(crpc.chat.streaming.getActiveStreamForThread.queryOptions({ threadId: id, unlockProof }));
    // A result from before this mount is not what this composer observed. Lunora's queries never go stale, so a remount takes
    // a cached result and nothing refetches it: only an answer after the mount counts.
    const [mountedAt] = useState(() => Date.now());
    const sessionFresh = sessionFetched || sessionAt > mountedAt;
    // The device list as this mount read it: one cached from before can predate a computer paired or renamed since.
    const devicesConfirmed = devicesAt > mountedAt || (devicesFetched && !devicesFailed);
    // Removed only on a list this mount read: a cached or failed one keeps the name it has, or says nothing, rather than "removed".
    const deviceName = sessionDevice?.name ?? (devices && devicesConfirmed ? null : undefined);
    // What the context row may show: an answer since the mount. A failed refetch also counts as fetched, but leaves the cached
    // session, perhaps the agent from before a switch.
    const sessionConfirmed = sessionAt > mountedAt || (sessionFetched && !sessionFailed);
    const liveFresh = liveFetched || liveAt > mountedAt;

    // The hand-over is spent once taken: the text lives in the box from here.
    useEffect(() => {
        if (seed !== "") {
            saveWorkerDraft(threadId, "");
        }
    }, [seed, threadId]);

    // A cached result from before the mount is asked again, once: a live query may not deliver a new value on its own.
    useEffect(() => {
        if (session !== undefined && !sessionFresh) {
            void refetchSession();
        }
    }, [session, sessionFresh, refetchSession]);
    useEffect(() => {
        if (devices !== undefined && !devicesConfirmed && !devicesFailed) {
            void refetchDevices();
        }
    }, [devices, devicesConfirmed, devicesFailed, refetchDevices]);
    useEffect(() => {
        if (live !== undefined && !liveFresh) {
            void refetchLive();
        }
    }, [live, liveFresh, refetchLive]);

    const running = live !== null && live !== undefined;
    const { data: waiting } = useQuery(crpc.acp.remote.getHostPendingPermissions.queryOptions(running ? { threadId: id } : skipToken));
    const [steeringNow, setSteeringNow] = useState(false);
    // Words added to the turn are kept outside the box (`steer-attempts.ts`), each until the computer is known to have taken its call.
    const steers = useSteers(threadId);
    // The words of "Ask for changes", written in a plan's card rather than in the box (`plan-changes.ts`).
    const planChanges = usePlanChanges(threadId);
    const isSendingPlanWords = Object.values(planChanges).some((entry) => entry.isSending);
    // Whether the computer's agent takes a message while it works (the desktop's report, `followUp: steer`): then "Add to this turn" is offered beside the queue.
    const { data: capabilities } = useQuery(crpc.acp.functions.getThreadCapabilities.queryOptions(running ? { threadId: id } : skipToken));
    const canAddToTurn = followUpControl(capabilities) === "steer";
    const cancel = useMutation(crpc.acp.remote.cancelHostTurn.mutationOptions());
    const answer = useMutation(crpc.acp.remote.answerHostPermission.mutationOptions());
    // "Ask for changes" holds the message box back until its decline is answered: offline it is refused at once (`networkMode` keeps TanStack
    // from pausing it first), never kept for the reconnect.
    const planDecline = useMutation({
        ...crpc.acp.remote.answerHostPermission.mutationOptions(undefined, { onlineOnly: true }),
        networkMode: "always",
    });

    const messages = useHostSendErrorMessages();

    // A call the computer never took (it was asleep, the turn was stopped first), or a request that was refused after the box was gone, gives the words
    // back, oldest first, in front of what was typed since. A call it took, or one still on its way, keeps them out of the box: the agent may apply them.
    // What the agent did with words added to the turn, said once the computer reports it (a computer that reports nothing leaves the sender with the box already cleared).
    const tellVerdict = useCallback(
        (verdict: SteerVerdict) => {
            if (verdict === "applied") {
                toast.success(t`Your message was added to the turn.`);
            } else if (verdict === "handed_back") {
                toast.info(t`The turn could not take your message, so it runs next as a message.`);
            } else {
                toast.error(t`Your message was not added to the turn.`);
            }
        },
        [t],
    );
    const hasReturnedSteer = steers.some((steer) => steer.state === "returned");

    useEffect(() => {
        if (!hasReturnedSteer) {
            return;
        }

        const returned = mergeReturnedSteers(threadId, box.read());

        if (returned === undefined) {
            return;
        }

        box.put(returned.text);

        const [why] = returned.reasons;

        if (why === "unreachable") {
            toast.error(t`The message may already have been added to the turn. Check the reply before you send it again.`);
        } else if (why !== undefined && why !== "failed" && messages[why as HostSendError] !== undefined) {
            toast.error(messages[why as HostSendError]);
        } else {
            toast.error(t`Your computer did not take the message, so it is back in the box.`);
        }
    }, [box, hasReturnedSteer, messages, threadId, t]);
    const moveCopy = useMoveCopy();
    const retireWords = useRetireWords();
    const fileQuoteMessages = useFileQuoteMessages();

    const queue = usePromptQueueStore(selectThreadQueue(threadId));
    const enqueue = usePromptQueueStore((state) => state.enqueue);
    const remove = usePromptQueueStore((state) => state.remove);
    const setHeld = usePromptQueueStore((state) => state.setHeld);
    const setPaused = usePromptQueueStore((state) => state.setPaused);
    const edit = usePromptQueueStore((state) => state.edit);
    const enqueueNext = usePromptQueueStore((state) => state.enqueueNext);
    const move = usePromptQueueStore((state) => state.move);
    const [editing, setEditing] = useState<{ id: string; text: string } | undefined>(undefined);
    const boxRef = useRef<HTMLTextAreaElement>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const editorRef = useRef<HTMLTextAreaElement>(null);

    // Opening an editor moves focus into it; closing one returns focus to the composer (Save and Cancel do that).
    useEffect(() => {
        editorRef.current?.focus();
    }, [editing?.id]);
    // Absent means queue: a message sent during a turn waits behind it, unless the person chose to interrupt.
    const userSettings = useUserSettings();
    const steerOnSend = userSettings.data?.hostFollowUpSteer === true;
    // The reason the head was refused, kept beside the paused queue after the toast has gone.
    const [queueError, setQueueError] = useState<string | undefined>(undefined);
    // Set when a send came too early: a move began, or the agent is opening its session. The session read normally shows it next, and this bridges the gap so
    // the head is not sent again at once. It lets go after a short wait.
    const [hold, setHold] = useState<HostHold | undefined>(undefined);
    const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const holdBriefly = (reason: HostHold) => {
        setHold(reason);
        clearTimeout(holdTimer.current);
        holdTimer.current = setTimeout(setHold, HOLD_MS, undefined);
        void refetchSession();
    };

    useEffect(() => () => clearTimeout(holdTimer.current), []);

    // Not before Lunora confirms the session: the optimistic chat layout (`OptimisticAuthGate`) paints before that.
    const { isAuthenticated } = useLunoraAuth();
    const queueOwnerId = sessionData?.user?.id;

    useEffect(() => {
        if (!isAuthenticated) {
            return undefined;
        }

        allowPromptQueueRestore(queueOwnerId);
        usePromptQueueStore.getState().hydrate(threadId);

        return usePromptQueueStore.getState().takeOverClosedTabs(threadId);
    }, [isAuthenticated, queueOwnerId, threadId]);

    // The queue's state machine (`host-queue.ts`). The ref is the truth, written synchronously on every event, so a decision
    // made between two renders (a lock granted, an answer arriving) reads the current phase; the state re-renders from it.
    const machineRef = useRef<HostQueueState>(INITIAL_HOST_QUEUE);
    const [machine, setMachine] = useState<HostQueueState>(INITIAL_HOST_QUEUE);

    // How often a turn ended, or was stopped, in a way that holds the queue: counted also while nothing is queued.
    const pausingEnds = useRef(0);

    const applyEffect = (effect: HostQueueEffect) => {
        const queued = usePromptQueueStore.getState().queues[threadId]?.items.length ?? 0;

        switch (effect.type) {
            case "held": {
                // The message stays where it is, unpaused and untried, and goes once the move is over, or the session its own send may have opened is ready.
                holdBriefly(effect.error);

                if (effect.itemId !== undefined) {
                    setHeld(threadId, [effect.itemId], true);
                }

                // An agent that opens is told above the box; a chat that began to move is news to who just sent.
                if (effect.error === "moving") {
                    toast.info(messages.moving);
                }

                break;
            }
            case "pause": {
                pausingEnds.current += 1;

                // With nothing queued there is nothing to hold, and a pause would hold the next message the person queues.
                if (queued > 0) {
                    setPaused(threadId, true);
                }

                break;
            }
            case "resume": {
                setPaused(threadId, false);
                break;
            }
            case "send-refused": {
                const message = messages[effect.error as keyof typeof messages] ?? messages.unreachable;

                // A refusal of a message that is no longer queued (another composer delivered it, or the person removed it) is not
                // this queue's to report.
                if (effect.itemId !== undefined) {
                    if (!stillQueued(threadId, effect.itemId)) {
                        return;
                    }

                    setHeld(threadId, [effect.itemId], false);
                    setPaused(threadId, true);
                    setQueueError(message);
                }

                toast.error(message);
                break;
            }
            default: {
                // A stop that failed for a message the person removed while it was in flight is not this queue's to report.
                if (!stillQueued(threadId, effect.itemId)) {
                    return;
                }

                // The reply did not stop, so the text stays paused at the head for the person to send next. The reason stays
                // beside the queue after the toast has gone.
                const message =
                    effect.type === "stop-undelivered"
                        ? t`The reply stopped, but the stop did not reach the computer, so the agent may still be running. Send next once it has stopped.`
                        : t`Could not stop the reply. Your message is queued; send it next when you are ready.`;

                setQueueError(message);
                toast.error(message);
            }
        }
    };

    const dispatch = (event: HostQueueEvent) => {
        const { effects, state } = stepHostQueue(machineRef.current, event);

        machineRef.current = state;
        setMachine(state);

        for (const effect of effects) {
            applyEffect(effect);
        }
    };

    // A message sent from here before the chat was left, and refused after: back in the box, with the reason it would have shown.
    const isGone = useReturnedSends(threadId, ({ error, isOwn, text: returnedText }) => {
        const { quotes: lines, text: returned } = withLinesAsChips(returnedText);
        const next = withReturned(box.read(), returned);

        changeQuotes([...lines, ...quotesRef.current]);

        pendingCursor.current = next.length;

        if (isOwn === true) {
            box.pick(next);
        } else {
            box.put(next);
        }

        applyEffect({ error: String(error), itemId: undefined, type: "send-refused" });
    });

    const { phase } = machine;
    const sending = phase.kind === "sending";

    // The box is kept for the next one of this chat and, across a reload, for the account (`useKeptBoxDraft`): what it keeps is what a new
    // send would carry, so a direct send in flight is not in it, and its answer coming back lost never makes it an unsent draft again.
    const { flush: keepDraftNow } = useKeptBoxDraft(
        threadId,
        () => {
            const left = quotesRef.current.filter((quote) => directSend.current?.quotes.includes(quote.id) !== true);
            // What a request carries is not left in the draft: only what was typed after it.
            const sent = directSend.current?.draft;
            const unsent = sent !== undefined && box.read().startsWith(sent) ? box.read().slice(sent.length).trimStart() : box.read();

            return left.length === 0 ? unsent : composeHostPrompt(left, unsent);
        },
        {
            isOwn: isAllOwn,
            isTyped: isAllTyped,
            onRestore: (stored, isOwn) => {
                const { quotes: lines, text: kept } = withLinesAsChips(stored);

                changeQuotes([...lines, ...quotesRef.current]);
                pendingCursor.current = kept.length;

                if (isOwn) {
                    box.pick(kept);
                } else {
                    box.put(kept);
                }
            },
            revision: [text, quotes.map((quote) => quote.id).join(","), phase.kind].join("\u{1}"),
            userId: sessionData?.user?.id,
        },
    );
    const interrupting = phase.kind === "awaiting-stop";

    const trimmed = cleanPromptText(text);
    // What a send carries: the quotes, then the typed text. The limit and the empty check are on this, not on the box alone.
    const composed = composeHostPrompt(quotes, trimmed);
    const snapshot = () => {
        return { draft: text, own: isAllOwn(), prompt: composed, quotes: quotes.map((quote) => quote.id), typed: isAllTyped() };
    };

    // Words an "Add to this turn" may have put into the turn keep their request id only while the box still holds them: edited or replaced, the old words are
    // not what a later send of the same text means. Not while a request is out, which still needs its id for a retry.
    useEffect(() => {
        // A render that trails the box (words just put back into it) judges nothing: the next one does.
        if (steeringNow || cleanPromptText(box.read()) !== trimmed) {
            return;
        }

        // Words still in a plan's card are held there as the box holds its own: a retry of them keeps its id.
        forgetOtherSteerAttempts(threadId, composed, trimmed, ...planChangesWords(planChanges));
    }, [box, composed, planChanges, steeringNow, threadId, trimmed]);
    const status = session?.status;
    // A read that answered with no session is a chat that is not this person's (a participant's: `getHostSession` answers only its owner), never a
    // session that is still being made, since the row is written with the thread.
    const unavailable = sessionFresh && session === null;
    // An ended session takes no message, except one the backend reopens the chat from with the next message (`canReopen`, the condition `acp/send.ts`
    // reopens on, `acp/lib/sessions.ts#isReopenMarked`; a backend from before it says `canResumeFork`).
    const reopens = status === "ended" && (session?.canReopen ?? session?.canResumeFork) === true;
    const blocked = unavailable || (status === "ended" && !reopens);
    // Why the box is shut, in words: the agent is signed out on that computer (told to the owner only; a locked chat gets no flow, only a pointer to
    // the device settings), the chat is not this person's, or the session simply ended.
    const agentName = session?.agentLabel ?? "";
    const computerName = deviceName ?? "";
    // The flow is for the owner of an unlocked chat that takes a message again (a locked chat and a participant never get this far); a chat that
    // cannot reopen keeps the sentence that sends them to the computer.
    const ownerSignIn = session?.signedOut === "sign_in" && computerName !== "";
    const inlineSignIn = ownerSignIn && reopens;
    const signIn = useHostSignIn(
        inlineSignIn
            ? { agentKey: session.agentKey, deviceId: session.deviceId, deviceName: computerName, since: session.lastEventAt ?? session.createdAt }
            : undefined,
    );
    let signedOutText: string | undefined;

    if (inlineSignIn && signIn.kind === "signed_in") {
        signedOutText = t`${agentName} is signed in on ${computerName}. Your next message starts it.`;
    } else if (inlineSignIn && signIn.kind === "flow") {
        signedOutText = t`${agentName} is signed out on ${computerName}.`;
    } else if (ownerSignIn) {
        signedOutText = t`${agentName} is signed out on ${computerName}. Open Neore on that computer and sign in under Devices.`;
    } else if (session?.signedOut !== undefined) {
        // A locked chat, or a computer whose name is not known (removed, or the list has not answered): no name to put in a sentence.
        signedOutText = t`The agent is signed out. Open the device settings to sign it in.`;
    }

    // Only somebody at that computer can trust the project: the words say where, and the next message starts the agent once it is.
    const untrustedText =
        session?.projectUntrusted === true
            ? t`${agentName} was not started: this project has agent settings that can run programs (hooks, MCP servers or plugins), and it is not trusted yet. Open Neore on the computer it runs on and trust the project under Coding agents, then send your message again.`
            : undefined;
    const modelName = session?.modelName ?? "";
    let modelText: string | undefined;

    switch (session?.modelNotTaken) {
        case "gone": {
            modelText = t`${agentName} was not started: it does not offer the model ${modelName} any more. Your message was not sent on another model. Send it in a new chat, or switch this chat to another agent.`;
            break;
        }
        case "refused": {
            modelText = t`${agentName} was not started: it did not take the model ${modelName}, which your plan may not include. Your message was not sent on another model. Send it again to try once more, or in a new chat.`;
            break;
        }
        case "unanswered": {
            modelText = t`${agentName} was not started: it did not answer when it was asked for the model ${modelName}. Your message was not sent on another model. Send it again to try once more, or in a new chat.`;
            break;
        }
        case "unconfirmed": {
            modelText = t`${agentName} was not started: it did not confirm that it is on the model ${modelName}. Your message was not sent on another model. Send it again to try once more, or in a new chat.`;
            break;
        }
        case "unlisted": {
            modelText = t`${agentName} was not started: it did not say which models it offers, so it could not be put on ${modelName}. Your message was not sent on another model. Send it again to try once more, or in a new chat.`;
            break;
        }
        default: {
            break;
        }
    }

    // A chat that was given up for another one of its message (`acp/keep-one.ts`): what became of its folder, for as long as it has not gone on.
    const retiredText = session?.retire !== undefined && status === "ended" ? retireWords.notice(session.retire) : undefined;
    const startFailureText = retiredText ?? signedOutText ?? untrustedText ?? modelText;

    // A start that failed because the agent is signed out also reopens: the box stays open, and the sign-in text says why it did not start.
    const blockedText = unavailable ? t`The agent is not available.` : (startFailureText ?? t`This session has ended. Start a new one from the desktop app.`);

    // The session opens, or a send was just answered so and the read has not shown it yet: a message typed now queues behind the one that is held.
    const starting = status === "starting" || hold === "session_starting";
    // A move to its own worktree is under way (the session's marker), or a send was just refused for it and the marker has not shown yet:
    // the box keeps its text, nothing is sent or queued, and a queued message waits at the head without a pause or a try.
    const moveMarker = moveMarkerOf(session);
    const moving = isMoving(moveMarker) || hold === "moving";
    const overLimit = composed.length > MAX_HOST_PROMPT_CHARS;
    const limitNote = overLimit || refusedPaste;
    const usage = session?.agentState?.usage;
    let costLine: string | undefined;

    if (usage?.cost !== undefined) {
        costLine = usage.cost.estimated
            ? t`Estimated cost at list prices: ${formatReportedCost(usage.cost, i18n.locale)}`
            : t`Cost reported by the agent: ${formatReportedCost(usage.cost, i18n.locale)}`;
    }

    const lastEnd = session?.lastEndReason;
    // With messages queued, Continue would wait behind them, so the queue's own Send next is the way on.
    const offerContinue = !running && !blocked && !moving && lastEnd !== undefined && CONTINUABLE.has(lastEnd) && queue.items.length === 0;
    // A refused paste keeps the draft it replaced, so the field shows the error and nothing may send that draft.
    const canWrite = composed !== "" && !overLimit && !refusedPaste && !blocked && !moving;
    const queuedLabel = t`Queued messages`;
    const queuedTotal = queue.items.length;
    // One whole message, so a translation can place the number where its language needs it.
    const queuedCount = t`Queued messages: ${queuedTotal}`;
    const queueing = shouldQueueMessage({ phase, queued: queue.items.length, running, starting });
    const head = queue.items[0];
    // Until both queries answer, "no session" and "no stream" are unknown, not idle: nothing drains before that.
    // Cached results are not current: both queries must have answered since this composer mounted, or a remounted composer
    // would act on a turn's state from before it was away.
    const loaded = sessionFresh && liveFresh && session !== undefined && live !== undefined;
    // A read that failed never loads, so the queue would wait without a word: the person is told, and can retry the reads.
    // A failed refetch after a read that succeeded keeps its data, so the queue still drains: only a read never answered is shown.
    const readFailed = (sessionFailed && session === undefined) || (liveFailed && live === undefined);
    const retryReads = () => {
        void refetchSession();
        void refetchLive();
    };

    // The turn running now: the session names the live host turn, and the stream query can show it first.
    const sessionLiveStreamId = session?.liveStreamId;
    const liveStreamId = sessionLiveStreamId ?? live?.streamId;
    const endStreamId = session?.lastEndStreamId;
    const endedReason = session?.lastEndedReason;

    // Every change of what the reads say is one observation; the machine tells a new turn end from a repeat by its stream.
    useEffect(() => {
        if (!loaded) {
            return;
        }

        dispatch({
            end: endStreamId === undefined ? undefined : { reason: endedReason, streamId: endStreamId },
            live: liveStreamId,
            sessionLive: sessionLiveStreamId,
            starting,
            type: "observed",
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `dispatch` writes the machine (through its ref) and the store only; the observed values named here decide when to look
    }, [loaded, liveStreamId, sessionLiveStreamId, endStreamId, endedReason, starting]);

    // A wait for an event that may never come ends after a deadline.
    useEffect(() => {
        if (!waitDeadline(phase)) {
            return undefined;
        }

        const timer = setTimeout(dispatch, WAIT_DEADLINE_MS, { type: "timed-out" });

        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `dispatch` reads the machine through `machineRef` and the queue from the store when it runs; the timer only follows the phase it waits in
    }, [phase]);

    // Lock requests made for this composer are aborted when it unmounts or moves to another thread; the signal also names the
    // hold this composer takes on the lock.
    const drainScope = useRef<AbortController | undefined>(undefined);

    // The drain lock is held from a send until its turn shows; once that is over, another tab may drain.
    useEffect(() => {
        if (!holdsDrainLock(phase)) {
            releaseDrainHold(drainScope.current?.signal);
        }
    }, [phase]);

    /**
     * The text of `draft` left the box, for the agent or for the queue. The box is cleared only if the person has not typed since: a draft typed meanwhile is not
     * the one that left. A fix prompt added meanwhile (the header's chip, `prefills`) did not leave either, but the text before it did: that text goes, so it is
     * not sent twice, and the prompts stay. If the draft was also edited, what is left is the sent message: only the prompts stay. Whether anything left the box.
     */
    const clearSentDraft = (draft: string | undefined, prefills: ReadonlyArray<string> = []): boolean => {
        const now = box.read();
        // Words sent alone from inside the box (held words, `heldWords`): what stands around them as paragraphs of their own is what was typed besides, and stays.
        const inside = draft === undefined || now === draft ? undefined : withoutParagraph(now, draft.trimEnd());

        if (draft === undefined || (now !== draft && prefills.length === 0 && inside === undefined)) {
            return false;
        }

        const sent = draft.trimEnd();
        // Nothing for an unchanged box.
        const rest = inside ?? (now.startsWith(sent) ? now.slice(sent.length).trimStart() : prefills.filter((prefill) => now.includes(prefill)).join("\n"));

        // An unchanged box gets no text effect to place the caret, so none waits for a later edit.
        pendingCursor.current = rest === "" || rest === now ? undefined : rest.length;
        box.sent(rest);

        return true;
    };

    /** A message goes from the box to the queue. `id` is the id of a direct send of it, which is spent: the queued message keeps it. */
    const moveToQueue = (
        { draft, own, prompt, quotes: sentQuotes = [], typed }: Outgoing,
        from: { heldAt?: number; id: string | undefined; prefills?: ReadonlyArray<string>; tried?: boolean },
    ) => {
        if (from.id !== undefined) {
            settleDirectSend(threadId, from.id);
        }

        enqueue(threadId, {
            attachments: [],
            ...(from.heldAt !== undefined && { heldAt: from.heldAt }),
            id: from.id,
            ...(own === true && { own }),
            text: prompt,
            ...(from.tried === true && { tried: true }),
            ...(typed === true && { typed }),
        });
        clearSentDraft(draft, from.prefills);
        // The quotes are in the queued text now, so they leave the chips whatever was typed meanwhile.
        dropQuotes(sentQuotes);
    };

    // A success clears the box only if the person has not typed since the send began.
    const send = async (outgoing: Outgoing, queuedId?: string) => {
        const { draft, linesOf, own, prompt, quotes: sentQuotes = [], typed } = outgoing;
        const before = machineRef.current;

        dispatch({ itemId: queuedId, type: "send" });

        // The machine refused it (another send is in flight, or the queue moved on since this send was decided): nothing is posted.
        if (machineRef.current === before) {
            return;
        }

        // A queued message is sent under its queue id, which is stored with it, so a retry after a lost answer finds the
        // first try, even across a reload, and two queued messages with the same text stay two messages. A direct send
        // keeps the id of its text's previous try (`direct-sends.ts`): a different text is a different message and gets its own.
        const requestId = queuedId ?? beginDirectSend(threadId, prompt).id;
        // Until the answer is in, the backend may take this send: the message's own turn could then be the one running.
        const triedBefore = queuedId === undefined ? directSendOf(threadId, prompt)?.mayBeTaken === true : isTried(threadId, queuedId);

        if (queuedId !== undefined) {
            usePromptQueueStore.getState().setTried(threadId, queuedId, true);
        }

        const refusalsBefore = refusals.current;
        const holdsBefore = queueHoldsOf(threadId);

        prefillsDuringSend.current = queuedId === undefined && draft !== undefined ? [] : null;

        directSend.current = queuedId === undefined && draft !== undefined ? { draft, quotes: sentQuotes } : undefined;
        // What this send carries leaves the stored draft now: a reload before its answer must not bring it back to be sent again.
        keepDraftNow();

        const result = await sendHostMessage({
            ...(own === true && typed !== true && { own }),
            requestId,
            ...(linesOf !== undefined && { taint: "web" as const }),
            text: prompt,
            threadId,
            ...(typed === true && { typed }),
        });
        const prefills = prefillsDuringSend.current ?? [];

        directSend.current = undefined;
        prefillsDuringSend.current = null;

        if (result.ok) {
            // A direct send's retry id is spent when it lands; a queued message never used it, so the draft's id is kept.
            if (queuedId === undefined) {
                settleDirectSend(threadId, requestId);
                // The chips this send carried went with it, whatever was typed meanwhile: a quote that was sent is not sent again.
                dropQuotes(sentQuotes);
            } else {
                remove(threadId, queuedId);
            }

            setQueueError(undefined);
            dispatch({ duplicate: result.duplicate, itemId: queuedId, streamId: result.streamId, type: "accepted" });

            // Only a textarea send has a draft; Continue sends a fixed prompt and leaves the box alone. A refusal of a paste since the send began stays.
            if (queuedId === undefined && clearSentDraft(draft, prefills) && refusals.current === refusalsBefore) {
                setRefusedPaste(false);
            }

            return;
        }

        // Another tab's turn can start before this composer's reads show it, so a refusal as a running turn reads again first,
        // with the send still in flight: nothing posts the head again meanwhile.
        let liveNow: string | undefined;

        if (result.error === "turn_running") {
            const [freshSession, freshLive] = await Promise.all([refetchSession(), refetchLive()]);

            liveNow = freshSession.data?.liveStreamId ?? freshLive.data?.streamId ?? undefined;
        }

        // A send whose answer never came may have been taken. A refusal answered after the repeat check proves the id was never
        // taken; one answered before it leaves an earlier try as it was.
        const taken = result.error === "unreachable" || (triedBefore && BEFORE_REPEAT_CHECK.has(result.error));

        if (queuedId === undefined) {
            refuseDirectSend(threadId, requestId, taken);
        } else {
            usePromptQueueStore.getState().setTried(threadId, queuedId, taken);
        }

        // Refused after the person left: the box that is open now, or the next one, has the message back and says why.
        if (draft !== undefined && isGone.current && returnDirectSend(threadId, { error: result.error, isOwn: own, text: prompt })) {
            return;
        }

        // A send that reopened the chat's session is answered "starting" (`acp/lib/session-resume.ts`): the message waits in the queue like one typed while any
        // session opens, so it goes once the session is open without another press.
        if (result.error === "session_starting" && queuedId === undefined) {
            moveToQueue(outgoing, { heldAt: Date.now(), id: requestId, prefills });
        }

        dispatch({ error: result.error, itemId: queuedId, live: liveNow, type: "refused" });

        // Stopped while this send was out: what its answer put back in the queue waits for the person as well.
        if (queueHoldsOf(threadId) !== holdsBefore) {
            holdHostQueue(threadId);
        }
    };

    // Whether the queue's head, if it is still `id`, may be sent now: read from the machine and the store, which are current
    // even when this render is not, and from the reads of the last render. The drain lock asks again once it is granted.
    const gates = { blocked, editing: editing?.id, liveStreamId, starting: starting || moving };
    const gatesRef = useRef(gates);

    useEffect(() => {
        gatesRef.current = gates;
    });

    const mayDrain = (candidate: string): boolean => {
        const current = usePromptQueueStore.getState().queues[threadId];
        const now = gatesRef.current;

        return (
            current?.items[0]?.id === candidate &&
            canSendQueueHead(machineRef.current, {
                blocked: now.blocked,
                editing: now.editing === candidate,
                headId: candidate,
                held: current.items[0]?.heldAt !== undefined,
                paused: current.paused,
                // A stream read that still shows a turn whose end the session has reported holds nothing back.
                running: isTurnLive(machineRef.current, now.liveStreamId),
                starting: now.starting,
            })
        );
    };

    useEffect(() => {
        const scope = new AbortController();

        drainScope.current = scope;

        return () => {
            scope.abort();
            // A hold this composer took on the lock is released with it: nothing else would end it once the composer is gone.
            releaseDrainHold(scope.signal);
        };
    }, [threadId]);

    useEffect(() => {
        const scope = drainScope.current;

        if (head === undefined || scope === undefined || !mayDrain(head.id)) {
            return;
        }

        const { id: headId, linesOf: headLinesOf, own: isHeadOwn, text: headText, typed: isHeadTyped } = head;

        sendUnderDrainLock(
            threadId,
            scope.signal,
            async () => {
                if (scope.signal.aborted || !mayDrain(headId)) {
                    return false;
                }

                // What this composer last rendered can trail another tab's turn: the reads are asked again, and a turn running
                // now leaves the head for its end.
                const [freshSession, freshLive] = await Promise.all([refetchSession(), refetchLive()]);

                // An end the machine has not taken in yet (a turn that started and stopped meanwhile) is decided first, by the
                // observation it is about to get.
                const unseenEnd = freshSession.data?.lastEndStreamId !== machineRef.current.lastEnd;

                return !scope.signal.aborted && !unseenEnd && (freshSession.data?.liveStreamId ?? freshLive.data?.streamId) === undefined && mayDrain(headId);
            },
            () => send({ linesOf: headLinesOf, own: isHeadOwn, prompt: headText, typed: isHeadTyped }, headId),
        );
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `send` and `mayDrain` read the machine (`machineRef`), the gates (`gatesRef`) and the store when they run; the head and the gates named here decide when to look
    }, [head, queue.paused, machine, blocked, running, liveStreamId, starting, moving, editing]);

    /** A message typed now goes behind the queue while a turn runs, and is sent at once otherwise. */
    const submit = (outgoing: Outgoing) => {
        if (queueing) {
            // A draft whose direct send failed is retried, not new: the first queued retry keeps that send's id, so a send the
            // backend already took is recognised as the same message. The id is handed over once; a later submission is new.
            const retry = directSendOf(threadId, outgoing.prompt);

            moveToQueue(outgoing, { id: retry?.id, tried: retry?.mayBeTaken });

            return;
        }

        void send(outgoing);
    };

    // While a turn runs, a send depends on the interrupt setting: nothing is sent until the setting has loaded. A failed read
    // is not a pending one; the setting then reads as its default, which queues.
    // Not while words are being added to the turn: the same text queued meanwhile would run again after it.
    const canSubmit = canWrite && !sending && !steeringNow && !isSendingPlanWords && (!running || !userSettings.isPending);
    // Send is off only for that wait, so the person is told what it waits for.
    const waitsForSetting = canWrite && !sending && running && userSettings.isPending;

    /** The message at the head waits, paused, until the stop is answered AND the stopped turn's end is seen. */
    const stopFor = (itemId: string, wasPaused: boolean) => {
        const streamId = liveStreamId as Id<"persistentStreams"> | undefined;

        dispatch({ itemId, streamId, type: "interrupt", wasPaused });
        void cancel
            .mutateAsync({ streamId, threadId: id })
            .catch(() => undefined)
            .then((outcome) => dispatch({ outcome, type: "stop-answered" }));
    };

    const commands = session?.agentState?.availableCommands;
    // `/fork` is the app's own command, so one the agent lists itself wins: its command is shown as it is and its text is sent to it.
    // An agent that has not listed commands (yet) has none to keep, so the app takes the word: sent to it, `/fork` would only be a message.
    const ownsFork = commands === undefined || !agentAdvertisesFork(commands);
    const forkSupported = isAvailable(capabilityOf(session?.capabilities, "sessions.fork"));
    // Why `/fork` cannot be offered now. The server still decides what the session read does not show (a session it has no id for yet).
    // `no_reply` is read off the session's own turns, which a fresh fork has none of although its chat holds the copied history: it only
    // keeps the menu entry away, and a typed `/fork` goes on to the confirmation, where the server answers for the chat.
    const forkRefusal = hostForkRefusal({
        busy: running || sending || interrupting,
        hasFinishedTurn: session?.lastEndStreamId !== undefined,
        hasText: isForkAttempt(text) && !isForkCommand(text),
        starting,
        supported: forkSupported,
    });
    const forkMessages = {
        busy: t`Wait for the reply to finish, then try again.`,
        has_text: t`/fork takes no text after it. Remove the text to fork this chat.`,
        no_reply: t`There is no finished reply to fork from yet.`,
        starting: t`Wait for the agent to be ready, then try again.`,
        unsupported: t`This agent cannot fork a session.`,
    };

    /** A typed `/fork`: opens the confirmation, or says why not. The draft stays either way; it goes once the fork is made. */
    const runForkCommand = () => {
        if (forkRefusal !== undefined && forkRefusal !== "no_reply") {
            toast.info(forkMessages[forkRefusal]);

            return;
        }

        setForkOpen(true);
    };

    /** The fork is made: the command leaves the draft, unless the person has typed something else since. */
    const forkMade = () => {
        if (!isForkCommand(box.read())) {
            return;
        }

        box.edit("");
    };

    /**
     * Puts a message at the head of the queue and answers its id there. Not the id of a direct send of the same text whose answer was lost:
     * the running turn may be that very send, and a resend under its id would come back as its duplicate, so the text would never run. The
     * lost send's id is spent, so a later send of the same text is not taken for it either.
     */
    const putNext = (message: { own?: true; text: string; typed?: true }): string | undefined => {
        const lost = directSendOf(threadId, message.text);

        if (lost !== undefined) {
            settleDirectSend(threadId, lost.id);
        }

        enqueueNext(threadId, { attachments: [], ...message });

        return usePromptQueueStore.getState().queues[threadId]?.items[0]?.id;
    };

    /** Interrupt and send: the text goes to the head of the queue, then the running reply is stopped, so it goes next. */
    const interrupt = () => {
        // The same command check as the send's: both buttons reach the queue through here, and `/fork` must never be queued.
        if (ownsFork && isForkAttempt(text)) {
            runForkCommand();

            return;
        }

        // An interrupt is a send of its own: words an earlier add may have left an id for are not what it means. A card's words stay held.
        forgetOtherSteerAttempts(threadId, ...planChangesWords(planChanges));

        const wasPaused = usePromptQueueStore.getState().queues[threadId]?.paused === true;
        const interruptId = putNext({ ...(isAllOwn() && { own: true }), text: composed, ...(isAllTyped() && { typed: true }) });

        box.sent("");
        dropQuotes(quotes.map((quote) => quote.id));

        if (interruptId !== undefined) {
            stopFor(interruptId, wasPaused);
        }
    };

    const sendNowFor = (itemId: string, state: HostQueueState) => {
        // The running turn may be any tried message's lost send, not only this one's: stopping it would lose that message.
        // A direct send whose answer was lost may be it too: its text sent again later would reuse its id and never run.
        const tried = directMayBeTaken || usePromptQueueStore.getState().queues[threadId]?.items.some((item) => item.tried === true) === true;

        return cancel.isPending || blocked || starting || moving || isSendingPlanWords
            ? undefined
            : sendNowAction(state, { itemId, running: isTurnLive(state, liveStreamId), tried });
    };

    /**
     * Send now: the queued message moves to the head and goes next, through the same machine as everything else. With a turn
     * running it is Interrupt and send for that message; with none, it goes past a paused queue, which stays paused behind
     * it. It keeps its id, so a send of it the backend already took comes back as a duplicate and starts nothing; for the same
     * reason, a message whose send may have been taken never stops a turn (`sendNowAction`).
     */
    const sendNow = (itemId: string) => {
        const action = sendNowFor(itemId, machineRef.current);

        if (action === undefined) {
            return;
        }

        // A move keeps the pause, so this is the queue's state from before Send now.
        const wasPaused = usePromptQueueStore.getState().queues[threadId]?.paused === true;

        move(threadId, itemId, 0);

        if (usePromptQueueStore.getState().queues[threadId]?.items[0]?.id !== itemId) {
            return;
        }

        setQueueError(undefined);

        if (action === "release") {
            dispatch({ itemId, type: "released" });

            return;
        }

        stopFor(itemId, wasPaused);
    };

    // Any Stop of this chat holds its queue (`holdHostQueue`), one from the agents of its message included: what the machine had let go waits again.
    const onHold = useEffectEvent(() => {
        dispatch({ type: "stopped" });
    });

    useEffect(() => onQueueHeld(threadId, onHold), [threadId]);

    /** Stop keeps what is queued behind the reply: the queue pauses first, so nothing starts once the reply is stopped. */
    const stop = () => {
        void stopHostChat(cancel.mutateAsync, { threadId: id }).catch(() => undefined);
    };

    const loadsHistory = session?.loadsHistory === true;

    /** Ends the load. What is queued waits for the person, as after any Stop: sent then, it goes to a fresh agent. */
    const stopLoading = () => {
        void stopHostChat(cancel.mutateAsync, { start: true, threadId: id }).catch(() => toast.error(t`Could not stop the agent. Try again.`));
    };

    // With the setting on, a message during a turn interrupts it, unless a stop is already pending: a second stop would
    // put a second message ahead of the first one typed.
    // The running turn may be a queued message's lost send: stopping it would lose that message, so the text queues instead.
    const anyTried = queue.items.some((item) => item.tried === true);
    const steering = running && steerOnSend && !cancel.isPending && !interrupting && !anyTried && canInterruptAndSend();
    let sendLabel = t`Send`;

    if (steering) {
        sendLabel = t`Interrupt and send`;
    } else if (queueing) {
        sendLabel = t`Queue`;
    }

    /**
     * The words an earlier add may have put into the turn that this box still holds, which go out alone under their own id and never inside a new message: the box
     * is those words (a quote chip beside them does not change that: the chip is another message's), or begins with them as a paragraph of its own.
     */
    const heldWords = (): string | undefined => {
        if (hasSteerAttempt(threadId, composed)) {
            return undefined;
        }

        return hasSteerAttempt(threadId, trimmed) ? trimmed : heldSteerWords(threadId, trimmed);
    };

    /**
     * Add to this turn: the words go into the turn that runs, and the agent takes them at its next step (never inside a tool). The box is cleared once the backend has
     * handed them to the computer, which says nothing of whether the agent applied them: they show in the reply when it does, and a Stop or the end of the turn
     * can still leave them out. A turn that is over by now is not an error: the text goes the ordinary way.
     */
    const steerNow = async () => {
        if (ownsFork && isForkAttempt(text)) {
            runForkCommand();

            return;
        }

        // Words an earlier add may have put into the turn, put back beside a draft, go out alone under their own id: the draft is another message.
        const held = heldWords();
        // What this press sends, taken before the wait: text typed while the request is out is not what was sent.
        const outgoing = held === undefined ? snapshot() : { draft: held, prompt: held, quotes: [], typed: isAllTyped() };
        const { draft: sentDraft, prompt: words, quotes: sentQuotes } = outgoing;

        // The words are in flight, not a draft: a box that goes meanwhile must not keep them, or they would be added again when the chat is back.
        directSend.current = { draft: sentDraft, quotes: sentQuotes };
        keepDraftNow();
        setSteeringNow(true);

        const outcome = await addToTurn({ keep: planChangesWords(planChanges), send: sendHostMessage, threadId, words });

        directSend.current = undefined;
        setSteeringNow(false);

        if (outcome.kind === "added") {
            dropQuotes(sentQuotes);

            // Only what was sent leaves the box: what was typed after it while the request was out stays.
            const rest = held === undefined ? withoutSentPrefix(box.read(), sentDraft) : (withoutParagraph(box.read(), held) ?? box.read());

            if (rest !== box.read()) {
                box.sent(rest);
            }

            setQueueError(undefined);

            return;
        }

        const { steerId } = outcome;

        // The turn is over, or this agent cannot be steered: the text goes the ordinary way, queued or sent, never as an interruption.
        if (outcome.kind === "turn_over") {
            if (isGone.current) {
                // The box that would queue it is gone: the words wait for the next one.
                returnSteer(threadId, steerId, "turn_not_running");

                return;
            }

            dropSteer(threadId, steerId);

            // Of a box with held words only those go the ordinary way, as a direct send of them from the front of the box: they leave it once the send is taken, and
            // stay while it is refused. The draft after them stays for its own press.
            submit(outgoing);

            return;
        }

        if (isGone.current) {
            // The words are in no box any more: they wait for the next one, with the reason it would have shown.
            returnSteer(threadId, steerId, outcome.error, outcome.mayBeTaken);

            return;
        }

        dropSteer(threadId, steerId);
        // Said where the person is looking: the queue's own line is only drawn while something is queued.
        toast.error(messages[outcome.error]);

        if (queue.items.length > 0) {
            setQueueError(messages[outcome.error]);
        }
    };

    /** Enter and the primary button do the same: interrupt while steering, otherwise queue or send. */
    const sendOrInterrupt = () => {
        // `/fork` is never sent to the agent, queued or steered in: it forks or says why it cannot.
        if (ownsFork && isForkAttempt(text)) {
            runForkCommand();

            return;
        }

        // Words an "Add to this turn" may have put into the turn are tried again under the same id, never sent again as another message.
        if (hasSteerAttempt(threadId, composed) || heldWords() !== undefined) {
            void steerNow();

            return;
        }

        if (steering) {
            interrupt();

            return;
        }

        submit(snapshot());
    };

    const slash = slashAtCursor(text, cursor);
    const forkChoice: MenuCommand = { builtin: true, description: t`Fork this chat from its last reply into a new chat`, name: "fork" };
    const choices: MenuCommand[] =
        slash === null || (closedFor?.text === text && closedFor.start === slash.start)
            ? []
            : [
                  ...matchingCommands(commands ?? [], slash.query),
                  ...(slash.trigger === "/" && ownsFork && forkRefusal === undefined && "fork".startsWith(slash.query.toLowerCase()) ? [forkChoice] : []),
              ];
    // A session that has ended disables the input, so its menu must not stay open over a control nobody can use.
    const menuOpen = !blocked && focused && slash !== null && choices.length > 0;
    const active = Math.min(activeIndex, Math.max(choices.length - 1, 0));
    const agentLabel = session?.agentLabel ?? t`Agent`;

    // After a pick the text is replaced; the cursor can only be placed once the textarea shows it.
    useEffect(() => {
        if (pendingCursor.current === undefined || boxRef.current === null) {
            return;
        }

        boxRef.current.setSelectionRange(pendingCursor.current, pendingCursor.current);
        pendingCursor.current = undefined;
    }, [text]);

    // The popup scrolls, so the active command is brought into view as the arrows move it.
    useEffect(() => {
        if (menuOpen) {
            list.current?.children.item(active)?.scrollIntoView({ block: "nearest" });
        }
    }, [active, menuOpen]);

    const pick = (command: MenuCommand) => {
        if (slash === null) {
            return;
        }

        const next = insertCommand(text, slash, command);

        // A pick that would make the draft too long to send is refused, so the draft stays one the person can send. The quotes count: they are sent too.
        if (composeHostPrompt(quotes, next.text).length > MAX_HOST_PROMPT_CHARS) {
            toast.error(t`That command would make the message too long to send.`);

            return;
        }

        // The app's `/fork`, picked from a draft that is nothing but it: the command is typed in and its confirmation opens.
        const opensFork = command.builtin === true && slash.start === 0 && text.slice(slash.end).trim() === "";

        setCursor(next.cursor);
        setActiveIndex(0);
        boxRef.current?.focus();

        if (next.text === text) {
            // The text does not change, so the effect above would not run: the caret is placed now, or it would wait for a later edit.
            pendingCursor.current = undefined;
            boxRef.current?.setSelectionRange(next.cursor, next.cursor);
            setForkOpen((current) => current || opensFork);

            return;
        }

        pendingCursor.current = next.cursor;
        // The agent names its commands, and a repository can.
        box.pick(next.text);
        setForkOpen((current) => current || opensFork);
    };

    /** Adds a chip beside the box, or says why it cannot. */
    const addQuote = (incoming: Parameters<typeof addHostQuote>[1]): AddedQuote["kind"] => {
        const added = addHostQuote({ quotes: quotesRef.current, text: cleanPromptText(box.read()) }, incoming, crypto.randomUUID(), MAX_HOST_PROMPT_CHARS);

        if (added.kind === "added") {
            changeQuotes(added.quotes);
        } else {
            // A duplicate or an empty selection says nothing: there is nothing to add and nothing wrong.
            const reasons: Partial<Record<typeof added.kind, string>> = {
                invalid: fileQuoteMessages.invalid,
                too_large: fileQuoteMessages.tooLarge,
                too_long: messages.too_large,
            };
            const reason = reasons[added.kind];

            if (reason !== undefined) {
                toast.error(reason);
            }
        }

        boxRef.current?.focus();

        return added.kind;
    };

    // A fix prompt from the header's pull request chip (`composer-prefill.ts`): added after the draft, never sent, cleaned of
    // hidden characters as typed text is. One that would make the draft too long to send is refused, as a command pick is.
    // A session that has ended takes no message: unregistered, the header's Catch up and Commit are not offered into a box nobody can use.
    // A named one is a chip beside the box, as a quote is.
    useComposerPrefill(blocked ? undefined : threadId, (prefill, label) => {
        if (label !== undefined) {
            addQuote({ messageId: "", prompt: label, text: prefill });

            return;
        }

        const current = box.read();
        const { text: prompt } = stripHiddenText(prefill);

        if (!current.includes(prompt)) {
            const { text: clean } = stripHiddenText(current.trim() === "" ? prompt : `${current.trimEnd()}\n${prompt}`, { keepTrailingJoiner: true });

            if (quotedBlock(quotesRef.current).length + clean.length > MAX_HOST_PROMPT_CHARS) {
                toast.error(messages.too_large);

                return;
            }

            prefillsDuringSend.current?.push(prompt);
            pendingCursor.current = clean.length;
            box.put(clean);
        }

        boxRef.current?.focus();
    });

    // Notes on places of a page, handed over by the desktop app (`use-page-notes.ts`): no pictures reach a coding agent, so the words alone go
    // in. Never sent. A box that is shut takes none.
    useComposerPageNotes(threadId, ({ notes }) => {
        if (blocked) {
            return "no-box";
        }

        const drafted = draftHostPageNotes({ quotes: quotesRef.current, text: cleanPromptText(box.read()) }, notes, MAX_HOST_PROMPT_CHARS, () =>
            crypto.randomUUID(),
        );

        if (drafted === undefined) {
            toast.error(messages.too_large);

            return "no-box";
        }

        changeQuotes(drafted.quotes);
        prefillsDuringSend.current?.push(drafted.added);
        pendingCursor.current = drafted.text.length;
        box.put(drafted.text);
        toast.info(t`The pictures of your notes were left out: a coding agent takes text only.`);
        boxRef.current?.focus();

        return "added-without-pictures";
    });

    // A quote chosen in a message of this thread (the selection menu's "Quote in reply"): a chip beside the box, not text in it. Only
    // quotes are taken here; a restore of a message's text stays pending for the cloud composer, as before. A box that is shut (a session
    // that has ended, an agent that is signed out, a chat that is not the person's) takes none, and says why, rather than letting the request
    // wait for a composer of another chat.
    const takeQuote = useEffectEvent((incoming: Parameters<typeof addHostQuote>[1], onQuoted?: (added: boolean) => void) => {
        if (blocked) {
            toast.error(blockedText);
            onQuoted?.(false);

            return;
        }

        const kind = addQuote(incoming);

        // A quote that was already a chip is in the draft: that is what the sender asked for.
        onQuoted?.(kind === "added" || kind === "duplicate");
    });

    useEffect(
        () =>
            onComposerRestore(
                (payload) => {
                    if (payload.quote !== undefined) {
                        takeQuote(payload.quote, payload.onQuoted);
                    }
                },
                // A quote of a file's lines is taken only by the composer of the thread whose folder it came from.
                (payload) => payload.quote !== undefined && (payload.quote.file === undefined || payload.quote.file.threadId === threadId),
            ),
        [threadId],
    );

    // A caret move that lands in another slash query lists other commands: the highlight starts again at the first, as an edit does.
    // A move within the same query keeps it.
    const moveCaret = (element: HTMLTextAreaElement) => {
        const position = caretOf(element);
        const moved = slashAtCursor(text, position);

        if (moved?.start !== slash?.start || moved?.query !== slash?.query) {
            setActiveIndex(0);
        }

        setCursor(position);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        // The key that ran send-and-next is still down: its repeat is not a send, in this composer or the next thread's.
        if (isHeldSendAndNextKeyRepeat(event.nativeEvent)) {
            event.preventDefault();

            return;
        }

        const chosen = choices[active];

        // Shift+Enter and Shift+Tab keep their usual meaning (a newline, the previous control), Ctrl/Cmd+Enter still sends, and an
        // arrow with a modifier (Shift extends the selection) is the textarea's, even while the menu is open.
        const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
        const modified = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
        // Enter and Tab with any modifier keep their usual meaning (Shift+Enter a newline, Ctrl/Cmd/Alt+Enter the send), and so does an arrow
        // with a modifier, which the textarea uses to extend the selection.
        const menuKey = SLASH_KEYS.has(event.key) && !((event.key === "Enter" || event.key === "Tab") && modified) && !(arrow && modified);

        if (menuOpen && !isImeKey(event.nativeEvent) && menuKey) {
            event.preventDefault();

            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                setActiveIndex((active + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
            } else if (event.key === "Escape") {
                setClosedFor(slash === null ? undefined : { start: slash.start, text });
            } else if (chosen !== undefined && !event.shiftKey) {
                pick(chosen);
            }

            return;
        }

        if (!canSubmit || event.key !== "Enter" || event.shiftKey || isImeKey(event.nativeEvent)) {
            return;
        }

        event.preventDefault();
        sendOrInterrupt();
    };

    /** Saves an edit of a queued message. An empty or over-long text leaves the message as it was. */
    const saveEdit = () => {
        if (editing === undefined) {
            return;
        }

        // The message went out while its editor was open: what was sent stays as it was sent.
        if (!canEditQueued(machineRef.current, editing.id)) {
            setEditing(undefined);
            boxRef.current?.focus();

            return;
        }

        const next = cleanPromptText(editing.text);

        // `/fork` is the app's command here, so a queued message may not become one: the editor stays open with the typed text.
        // An agent that lists a `fork` command of its own keeps it, and its text can be queued as any other.
        if (ownsFork && isForkAttempt(next)) {
            toast.info(t`/fork cannot be queued. Remove it from the message to save your edit.`);

            return;
        }

        const position = queue.items.findIndex((item) => item.id === editing.id);
        const original = queue.items[position]?.text;

        if (next !== "" && next.length <= MAX_HOST_PROMPT_CHARS && next !== original && position !== -1) {
            edit(threadId, editing.id, next);

            // A changed refused head is a new message: the reason its old send was refused no longer describes it.
            if (position === 0) {
                setQueueError(undefined);
            }

            // The edited message took a new id: whatever the machine held it by follows it.
            const renamed = usePromptQueueStore.getState().queues[threadId]?.items[position]?.id;

            if (renamed !== undefined && renamed !== editing.id) {
                dispatch({ from: editing.id, to: renamed, type: "edited" });
            }
        }

        setEditing(undefined);
        boxRef.current?.focus();
    };

    // An edit that looks filled but is only hidden characters cleans to nothing: Save is off, and the note says why.
    const onlyHidden = editing !== undefined && editing.text.trim() !== "" && cleanPromptText(editing.text) === "";

    const answerArgs = (request: PendingRequest, choice: PermissionAnswer) => {
        // The card shows the plan whole and says that a session was resumed, which the server asks of whoever allows it.
        return {
            ...choice,
            ...(request.plan !== undefined && { planShown: true as const }),
            ...(request.resumed === true && { resumedShown: true as const }),
            requestId: request.requestId,
            threadId: id,
        };
    };
    /** Why an answer the server did not take was not sent. */
    const answerRefusal = (reason: "busy" | "not_waiting" | "offline" | "outdated" | undefined) =>
        reason === "not_waiting" ? t`That request is no longer waiting.` : messages[reason ?? "busy"];
    const answerRequest = (request: PendingRequest, choice: PermissionAnswer) => {
        answer.mutate(answerArgs(request, choice), {
            onError: () => toast.error(t`Could not send your answer.`),
            onSuccess: (result) => {
                if (!result.sent) {
                    toast.error(answerRefusal(result.reason));
                }
            },
        });
    };

    /**
     * A declined plan's words go next in the queue: at once where nothing runs, else when the turn ends well. Putting them there lifts a
     * pause, so the person's own is set again, and so is the hold of a Stop or a failure since Send (`isHeld`).
     */
    const queuePlanWords = (words: string, isHeld: boolean) => {
        const wasPaused = usePromptQueueStore.getState().queues[threadId]?.paused === true;

        putNext({ text: words, typed: true });

        if (wasPaused || isHeld) {
            setPaused(threadId, true);
        }
    };

    const planCards = usePlanChangeCards({
        boxTexts: () => [composed, cleanPromptText(box.read())],
        canAddToTurn,
        decline: async (request, choice) => {
            const result = await planDecline.mutateAsync(answerArgs(request, choice)).catch(() => undefined);

            if (result === undefined) {
                return t`Could not send your answer.`;
            }

            return result.sent ? undefined : answerRefusal(result.reason);
        },
        isAdding: steeringNow,
        keepInBox: (words) => {
            box.pick(appendParagraph(box.read(), words));
            boxRef.current?.focus();
        },
        // A turn that runs has requests of its own to read, and they may still be out.
        loaded: loaded && !running,
        onSent: () => {
            // The card took the focus with it. Whoever works somewhere else by now, in another pane perhaps, keeps theirs.
            const holder = document.activeElement;
            const wasInCard = holder !== null && holder.closest("[data-request-card]") !== null && rootRef.current?.contains(holder) === true;

            if (holder === null || holder === document.body || wasInCard) {
                boxRef.current?.focus();
            }
        },
        queueNext: queuePlanWords,
        takesCommand: (words) => {
            // `/fork` is the app's command and never goes to the agent: it says why it cannot run now, and the plan is not declined.
            if (!ownsFork || !isForkAttempt(words)) {
                return false;
            }

            runForkCommand();

            return true;
        },
        threadId,
        waiting,
        watchForHold: () => {
            const holds = queueHoldsOf(threadId);
            const pauses = pausingEnds.current;

            // A box that has gone sees no Stop and no end any more.
            return () => isGone.current || queueHoldsOf(threadId) !== holds || pausingEnds.current !== pauses;
        },
    });

    // What the person is busy with keeps the box open, and opens it when it is put there from elsewhere (`thread/composer-fold.tsx`). A
    // field that is off takes no click that could open it, so its box does not fold.
    const keepsOpen = text.trim() !== "" || quotes.length > 0 || editing !== undefined || forkOpen || blocked || planCards.requests.length > 0;

    return (
        <div className={cn("not-prose relative flex w-full flex-col gap-2", className)} ref={rootRef}>
            <DiffCommentsDraft takesFocus threadId={threadId} />
            {session?.withoutProject === true && (
                <p className="text-muted-foreground text-sm">
                    {t`An API key or another program started this chat, so it does not use the project's own agent settings, and the project's skills may be missing. Start a chat of your own to use them.`}
                </p>
            )}
            {/* `contents` while nothing starts: the region is mounted, and the column's gap has nothing to count. */}
            <div className={cn("text-muted-foreground items-center gap-2 text-sm", starting ? "flex" : "contents")}>
                <StatusMessage className="flex items-center gap-2">
                    {starting && (
                        <>
                            <CircleNotchIcon aria-hidden="true" className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                            {loadsHistory
                                ? t`The agent is loading this chat's history on your computer, which can take minutes for a long chat. A message you send now goes out once it is up.`
                                : t`Starting the agent on your computer. A message you send now goes out once it is up.`}
                        </>
                    )}
                </StatusMessage>
                {starting && loadsHistory && (
                    <Button disabled={cancel.isPending} onClick={stopLoading} size="sm" type="button" variant="outline">
                        {t`Stop`}
                    </Button>
                )}
            </div>
            <StatusMessage className="text-muted-foreground flex items-center gap-2 text-sm">
                {moving && (
                    <>
                        <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
                        {moveMarker?.kind === "handoff"
                            ? t`This chat is going to your other computer. You can send in a moment.`
                            : t`This chat is moving to its worktree. You can send in a moment.`}
                    </>
                )}
            </StatusMessage>
            <StatusMessage className="text-muted-foreground text-sm">
                {moveMarker?.state === "failed" && !moving && moveCopy.failedLine(moveMarker.reason ?? "failed", moveMarker.branch)}
            </StatusMessage>
            {blocked && (
                // Focusable by script: where focus lands when a handoff opens this chat, whose input is disabled.
                // repo-rule-disable-next-line live-region-mounted-with-its-message -- a focus target that is only focusable once it has its text, so it cannot stay mounted empty
                <p className="text-muted-foreground text-sm" data-focus-fallback="" role="status" tabIndex={-1}>
                    {blockedText}
                </p>
            )}
            <StatusMessage className="text-muted-foreground text-sm">
                {reopens && (startFailureText ?? t`The agent did not start. Your next message starts it again.`)}
            </StatusMessage>
            {inlineSignIn && signIn.kind !== "signed_in" && (
                <HostSignIn deviceId={session.deviceId} deviceName={computerName} lastSeenAt={sessionDevice?.lastSeenAt} view={signIn} />
            )}
            <StatusMessage className="text-destructive text-sm">
                {computerOutdated && t`Neore on this computer is out of date, so the agent cannot use it. Update the app there to turn it back on.`}
            </StatusMessage>
            <DeviceLoadWarnings device={devices?.find((device) => device._id === session?.deviceId)} />
            <HostFileOverlap overlaps={session?.fileOverlaps} threadId={threadId} />
            <div className={COMPOSER_TRAY}>
                <div className="flex flex-col gap-2 not-empty:pb-2">
                    <RequestKeys>
                        {planCards.requests.length > 0 && (
                            <ul aria-label={t`Permission requests from the agent`} className="flex flex-col gap-2">
                                {planCards.requests.map((request) => (
                                    <PermissionRequestCard
                                        busy={answer.isPending || planDecline.isPending}
                                        changes={planCards.changesFor(request)}
                                        key={request.requestId}
                                        onAnswer={(choice) => answerRequest(request, choice)}
                                        request={request}
                                    />
                                ))}
                            </ul>
                        )}
                        {HAS_PREVIEWS && (
                            <Suspense fallback={null}>
                                <HostPreview threadId={threadId} />
                            </Suspense>
                        )}
                        <HostQuestions agent={agentLabel} running={running} threadId={threadId} unlockProof={unlockProof} />
                        <HostSecretRequest agent={agentLabel} threadId={threadId} unlockProof={unlockProof} />
                    </RequestKeys>
                </div>
                <StatusMessage as="div" className="flex items-center justify-between gap-2 px-2 ps-3 pt-0.5 pb-2 text-sm">
                    {offerContinue && (
                        <>
                            <span>{t`The last turn stopped before it finished.`}</span>
                            <Button
                                disabled={sending}
                                onClick={() => {
                                    // Fixed words, which name nothing: said as the person's, so the agent is not made to start again for them.
                                    submit({ own: true, prompt: t`Continue where you left off.` });
                                }}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                {t`Continue`}
                            </Button>
                        </>
                    )}
                </StatusMessage>
                <p aria-live="polite" className="sr-only" role="status">
                    {queue.items.length > 0 ? queuedCount : ""}
                </p>
                <FoldAway>
                    {queue.items.length > 0 && (
                        <section aria-label={queuedLabel} className="flex flex-col gap-2 px-1.5 pt-1 pb-2.5">
                            <ol className="flex flex-col gap-1">
                                {queue.items.map((item, index) => (
                                    // A queued prompt that holds lines of a file or a diff is kept out of analytics capture, its edit box included.
                                    <li
                                        className={cn(
                                            "surface-flat flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm",
                                            isMaskedMessage(item.text) && "ph-no-capture",
                                        )}
                                        key={item.id}
                                    >
                                        {editing?.id === item.id ? (
                                            <div className="flex min-w-0 flex-1 flex-col gap-2">
                                                <textarea
                                                    aria-label={t`Edit queued message`}
                                                    className="bg-background w-full resize-none rounded-md border px-2 py-1 text-sm"
                                                    maxLength={MAX_HOST_PROMPT_CHARS}
                                                    onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                                                    ref={editorRef}
                                                    rows={2}
                                                    spellCheck
                                                    value={editing.text}
                                                />
                                                <StatusMessage className="text-muted-foreground text-xs" id="host-queue-edit-note">
                                                    {onlyHidden && t`This text is only hidden characters, so there is nothing to save.`}
                                                </StatusMessage>
                                                <span className="flex gap-1">
                                                    <Button
                                                        aria-describedby={onlyHidden ? "host-queue-edit-note" : undefined}
                                                        disabled={
                                                            cleanPromptText(editing.text) === "" || cleanPromptText(editing.text).length > MAX_HOST_PROMPT_CHARS
                                                        }
                                                        onClick={saveEdit}
                                                        size="sm"
                                                        type="button"
                                                    >
                                                        {t`Save`}
                                                    </Button>
                                                    <Button
                                                        onClick={() => {
                                                            setEditing(undefined);
                                                            boxRef.current?.focus();
                                                        }}
                                                        size="sm"
                                                        type="button"
                                                        variant="ghost"
                                                    >
                                                        {t`Cancel`}
                                                    </Button>
                                                </span>
                                            </div>
                                        ) : (
                                            <span className="min-w-0 truncate">{item.text}</span>
                                        )}
                                        <span className="flex shrink-0 gap-1">
                                            {index === 0 && queue.paused && item.heldAt === undefined && (
                                                <Button
                                                    disabled={blocked || sending}
                                                    onClick={() => {
                                                        setQueueError(undefined);
                                                        setPaused(threadId, false);
                                                    }}
                                                    size="sm"
                                                    type="button"
                                                >
                                                    {t`Send next`}
                                                </Button>
                                            )}
                                            {/* An unpaused head goes next anyway; a paused one is sent alone, the messages behind it stay paused (Send next resumes them all). */}
                                            {editing?.id !== item.id && (index > 0 || running || queue.paused) && (
                                                <Button
                                                    aria-label={t`Send queued message ${index + 1} now`}
                                                    disabled={sendNowFor(item.id, machine) === undefined}
                                                    onClick={() => sendNow(item.id)}
                                                    size="sm"
                                                    type="button"
                                                    variant="outline"
                                                >
                                                    {t`Send now`}
                                                </Button>
                                            )}
                                            {editing?.id !== item.id && (
                                                <Button
                                                    aria-label={t`Edit queued message ${index + 1}`}
                                                    disabled={!canEditQueued(machine, item.id)}
                                                    onClick={() => setEditing({ id: item.id, text: item.text })}
                                                    size="sm"
                                                    type="button"
                                                    variant="ghost"
                                                >
                                                    {t`Edit`}
                                                </Button>
                                            )}
                                            <Button
                                                aria-label={t`Remove queued message ${index + 1}`}
                                                disabled={phase.kind === "sending" && phase.itemId === item.id}
                                                onClick={() => {
                                                    // The refusal reason belongs to the head only: removing a later message leaves it.
                                                    if (index === 0) {
                                                        setQueueError(undefined);
                                                    }

                                                    remove(threadId, item.id);
                                                }}
                                                size="sm"
                                                type="button"
                                                variant="ghost"
                                            >
                                                {t`Remove`}
                                            </Button>
                                        </span>
                                    </li>
                                ))}
                            </ol>
                            {queueError !== undefined && (
                                <p className="text-destructive text-xs" role="alert">
                                    {queueError}
                                </p>
                            )}
                            {readFailed && (
                                <div className="text-destructive flex items-center gap-2 text-xs" role="alert">
                                    <span>{t`The chat's state could not be read, so queued messages wait.`}</span>
                                    <Button onClick={retryReads} size="sm" type="button" variant="outline">
                                        {t`Retry`}
                                    </Button>
                                </div>
                            )}
                            {queue.paused ? (
                                <p className="text-muted-foreground text-xs" role="status">
                                    {t`The queue is paused. Send next to go on with the queued messages.`}
                                </p>
                            ) : (
                                running && (
                                    <p className="text-muted-foreground text-xs" role="status">
                                        {t`Queued messages go out in order once the reply ends.`}
                                    </p>
                                )
                            )}
                        </section>
                    )}
                </FoldAway>
                {running && <ComposerRunning disabled={cancel.isPending} onStop={stop} />}
                <FoldAway holdsField when={running}>
                    <div className={COMPOSER_CARD} data-keeps-open={keepsOpen || undefined}>
                        <HostQuoteChips
                            onEditPrompt={(quote) => {
                                const next = `${quote.text}\n\n${box.read()}`.trimEnd();

                                dropQuotes([quote.id]);
                                pendingCursor.current = next.length;
                                box.put(next);
                                boxRef.current?.focus();
                            }}
                            onRemove={(quoteId) => {
                                dropQuotes([quoteId]);
                                // The chip that had focus is gone: focus goes back to the box, not to the page.
                                boxRef.current?.focus();
                            }}
                            quotes={quotes}
                        />
                        <div className="relative min-w-0">
                            {menuOpen && (
                                <ul
                                    aria-label={t`Commands from ${agentLabel}`}
                                    className="bg-popover surface-edge absolute bottom-full left-0 z-10 mb-1 max-h-64 w-full max-w-md overflow-auto rounded-xl p-1 text-sm"
                                    id={listId}
                                    ref={list}
                                    role="listbox"
                                >
                                    {choices.map((command, index) => (
                                        // The keyboard picks from the box (aria-activedescendant), so an option is not focused and needs no key listener.
                                        // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the box owns the keyboard path for these options
                                        <li
                                            aria-selected={index === active}
                                            className={cn("flex cursor-pointer flex-col gap-0.5 rounded px-2 py-1.5", index === active && "bg-accent")}
                                            id={`${listId}-${index}`}
                                            key={command.name}
                                            onClick={() => pick(command)}
                                            onMouseDown={(event) => {
                                                // Keeps the textarea focused; the pick runs on the click, which a touch or assistive technology also sends.
                                                event.preventDefault();
                                            }}
                                            role="option"
                                        >
                                            <span className="flex items-baseline gap-2">
                                                <span className="font-mono font-medium">{`/${command.name}`}</span>
                                                {command.hint !== undefined && command.hint !== "" && (
                                                    <span className="text-muted-foreground font-mono text-xs">{command.hint}</span>
                                                )}
                                                {command.builtin !== true && (
                                                    <span className="text-muted-foreground ml-auto shrink-0 rounded border px-1 text-xs">{agentLabel}</span>
                                                )}
                                            </span>
                                            {command.description !== undefined && command.description !== "" && (
                                                <span className="text-muted-foreground text-xs">{command.description}</span>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            )}
                            <textarea
                                aria-activedescendant={menuOpen ? `${listId}-${active}` : undefined}
                                aria-autocomplete="list"
                                aria-controls={menuOpen ? listId : undefined}
                                aria-describedby={limitNote ? "host-composer-limit" : undefined}
                                aria-expanded={menuOpen}
                                aria-invalid={limitNote || undefined}
                                aria-label={t`Message to the coding agent`}
                                className="block field-sizing-content max-h-40 min-h-12 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-base outline-none disabled:opacity-60"
                                // The box is the composer's focus area for F6, as the cloud composer's editor is (`composer-tiptap/editor-attributes.ts`).
                                data-focus-area="composer"
                                disabled={blocked}
                                onBlur={() => setFocused(false)}
                                onChange={(event) => {
                                    // Typed and pasted text both come through here, whole: a length limit on the element would cut a paste
                                    // before its hidden characters are removed. A joiner at the end waits for the next letter.
                                    const element = event.currentTarget;
                                    const { selectionStart, selectionEnd, value } = element;

                                    // Refused before any scan: the controlled value stays as it was.
                                    if (exceedsRawInputLimit(value, MAX_HOST_PROMPT_CHARS)) {
                                        refusals.current += 1;
                                        setRefusedPaste(true);
                                        toast.error(messages.too_large);

                                        return;
                                    }

                                    setRefusedPaste(false);

                                    // Any edit reopens the menu: a dismissal holds for the text it was made on, and only until the next edit.
                                    setClosedFor(undefined);
                                    setActiveIndex(0);

                                    const { removed, text: clean } = stripHiddenText(value, { keepTrailingJoiner: true });
                                    const hidden = removed > 0 ? findHiddenText(value, { keepTrailingJoiner: true }) : [];

                                    // The controlled value is set back to the clean text after this handler, which moves the caret to the end.
                                    // The menu's caret is where the person left it, once that has happened.
                                    setCursor(caretAfterRemoval(caretOf(element), hidden));

                                    if (removed > 0) {
                                        // A stable id: repeated removals update one notification instead of stacking.
                                        toast.info(t`Hidden characters were removed from your message.`, { id: "host-composer-hidden-text" });

                                        // Put the selection where the person left it, once the controlled value has been set.
                                        const start = caretAfterRemoval(selectionStart, hidden);
                                        const end = caretAfterRemoval(selectionEnd, hidden);

                                        queueMicrotask(() => element.setSelectionRange(start, end));
                                    }

                                    box.edit(clean, (event.nativeEvent as InputEvent).inputType?.startsWith("history"));
                                }}
                                onClick={(event) => moveCaret(event.currentTarget)}
                                onFocus={() => setFocused(true)}
                                onKeyDown={onKeyDown}
                                onKeyUp={(event) => moveCaret(event.currentTarget)}
                                placeholder={t`Message the agent on your computer`}
                                ref={boxRef}
                                role="combobox"
                                rows={1}
                                spellCheck
                                value={text}
                            />
                        </div>
                        <FoldAway>
                            <div className="flex items-center justify-end gap-1.5 px-2 pb-2">
                                {running && canAddToTurn && !interrupting && !anyTried && (
                                    <Button
                                        className="h-9 rounded-full px-3.5 max-sm:h-11"
                                        disabled={cancel.isPending || !canSubmit || steeringNow}
                                        onClick={steerNow}
                                        type="button"
                                        variant="outline"
                                    >
                                        {t`Add to this turn`}
                                    </Button>
                                )}
                                {running && !steerOnSend && !interrupting && !anyTried && canInterruptAndSend() && (
                                    <Button
                                        className="h-9 rounded-full px-3.5 max-sm:h-11"
                                        disabled={cancel.isPending || !canSubmit}
                                        onClick={interrupt}
                                        type="button"
                                        variant="outline"
                                    >
                                        {t`Interrupt and send`}
                                    </Button>
                                )}
                                {steering || queueing ? (
                                    <Button className="h-9 rounded-full px-3.5 max-sm:h-11" disabled={!canSubmit} onClick={sendOrInterrupt} type="button">
                                        {sendLabel}
                                    </Button>
                                ) : (
                                    <Button
                                        aria-label={sendLabel}
                                        className={cn(COMPOSER_ROUND_CONTROL, "transition-none")}
                                        disabled={!canSubmit}
                                        onClick={sendOrInterrupt}
                                        size="icon"
                                        type="button"
                                    >
                                        <ArrowUpIcon aria-hidden="true" className="size-4.5" />
                                    </Button>
                                )}
                            </div>
                        </FoldAway>
                    </div>
                </FoldAway>
                <FoldAway>
                    <div className={COMPOSER_STRIP}>
                        {/* Keyed by the session too: a new session in the thread starts with no change of its own waiting. */}
                        <HostOptions
                            ended={status === "ended"}
                            key={`${threadId}:${session?._id ?? ""}`}
                            optionResult={session?.optionResult}
                            sessionId={session?._id ?? ""}
                            state={session?.agentState}
                            threadId={threadId}
                        />
                        {usage !== undefined && usage.size > 0 && (
                            <div className="ms-auto px-2">
                                <ContextUsageMeter contextWindow={usage.size} detail={costLine} usedTokens={usage.used} />
                            </div>
                        )}
                    </div>
                </FoldAway>
            </div>
            <FoldAway>
                <HostFork
                    capabilities={session?.capabilities}
                    disabled={starting}
                    inWorktree={session?.worktree?.state === "active"}
                    onForked={forkMade}
                    onOpenChange={setForkOpen}
                    open={forkOpen}
                    threadId={threadId}
                />
            </FoldAway>
            {/* Where the agent works, under the box; the controls above it are what changes the next message. Only a session read
                since this mount: a cached one can be the agent this thread ran before a switch. */}
            <FoldAway>
                {sessionConfirmed && session !== undefined && session !== null && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <HostContextRow
                            agentLabel={agentNameOf(session.agentLabel, session.modelName)}
                            deviceId={session.deviceId}
                            deviceName={deviceName}
                            folderId={session.folderId}
                            folderLabel={session.folderLabel}
                        />
                        {session.isOneOfSeveral === true && (
                            <Suspense fallback={null}>
                                <RunGroup threadId={threadId} />
                            </Suspense>
                        )}
                        {/* Clones into the folder this session was given, so a result belongs to that session (the key). A session that ended has
                        nothing to clone into, even a fork the next message would reopen: the backend refuses every ended session. A chat
                        opened with its passcode (a proof is held) is locked, and a clone from a locked chat is refused whatever the proof. */}
                        {unlockProof === undefined ? (
                            <HostClone
                                ended={status === "ended"}
                                folderLabel={session.folderLabel}
                                key={session._id}
                                sessionId={session._id}
                                threadId={threadId}
                            />
                        ) : (
                            <span className="text-muted-foreground text-xs">{t`Cloning is off while this chat is unlocked with its passcode.`}</span>
                        )}
                    </div>
                )}
            </FoldAway>
            <StatusMessage className="text-muted-foreground text-xs">
                {waitsForSetting && t`Checking whether a message sent now interrupts the reply or waits behind it.`}
            </StatusMessage>
            <StatusMessage className="text-destructive text-xs" id="host-composer-limit">
                {limitNote && messages.too_large}
            </StatusMessage>
            {steers.map((steer) =>
                steer.state === "waiting" && steer.callId !== undefined ? (
                    <SteerWatcher isTurnRunning={running || live === undefined} key={steer.id} onVerdict={tellVerdict} steer={steer} threadId={threadId} />
                ) : null,
            )}
        </div>
    );
};

/**
 * One composer per thread: its queue hold, the send in flight and the turn being tracked belong to that thread, so a
 * switch to another thread starts them fresh instead of carrying them over.
 */
const HostComposer: FC<{ className?: string; threadId: string }> = ({ className, threadId }) => (
    <HostComposerForThread className={className} key={threadId} threadId={threadId} />
);

export default HostComposer;
