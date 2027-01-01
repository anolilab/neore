import { cleanPromptText } from "@/features/chat/core/utils/prompt-queue";

import type { PendingRequest, PermissionAnswer, PlanChangesControls } from "./host-permission-card";
import { sendHostMessage } from "./host-send";
import useHostSendErrorMessages from "./host-send-errors";
import { closePlanChanges, openPlanChanges, planChangesOfThread, planChangesWords, updatePlanChanges, usePlanChanges } from "./plan-changes";
import { addToTurn, dropSteer, hasSteerAttempt } from "./steer-attempts";

/** What "Ask for changes" takes from the message box it sends through. */
interface PlanChangesBox {
    /** The box's own texts, whose request ids an add from a card must not forget. */
    boxTexts: () => string[];
    canAddToTurn: boolean;
    /** Declines the plan. Answers why that did not get through, or `undefined`. */
    decline: (request: PendingRequest, answer: PermissionAnswer) => Promise<string | undefined>;
    /** The box's own "Add to this turn" is out. */
    isAdding: boolean;
    /** Takes words that have nowhere else to go into the message box. */
    keepInBox: (words: string) => void;
    /** The reads have answered since the box mounted, and no turn runs: a request that is not listed then is gone. */
    loaded: boolean;
    onSent: () => void;
    /** Puts the words next in the queue. `isHeld`: they wait there for the person. */
    queueNext: (words: string, isHeld: boolean) => void;
    /** Whether `words` are a command of the app's, which never goes to the agent; if so it has been answered. */
    takesCommand: (words: string) => boolean;
    threadId: string;
    waiting: PendingRequest[] | undefined;
    /** Called at Send. What it returns says whether a Stop, or an end of a turn that holds the queue, has come since. */
    watchForHold: () => () => boolean;
}

/**
 * What "Ask for changes" on a coding agent's plan does: the decline first, then the words, the way a message typed during a turn reaches the
 * agent. Answers the request cards to draw, and each one's controls.
 */
const usePlanChangeCards = ({
    boxTexts,
    canAddToTurn,
    decline,
    isAdding,
    keepInBox,
    loaded,
    onSent,
    queueNext,
    takesCommand,
    threadId,
    waiting,
    watchForHold,
}: PlanChangesBox): { changesFor: (request: PendingRequest) => PlanChangesControls | undefined; requests: PendingRequest[] } => {
    const messages = useHostSendErrorMessages();
    const entries = usePlanChanges(threadId);
    const isSending = Object.values(entries).some((entry) => entry.isSending);

    /**
     * Answers why the words could not be sent; they then stay in the card's field. `isDropped`: the field was emptied during a wait, as an
     * account switch does, and the words are nobody's to queue any more.
     */
    const give = async (words: string, isHeld: () => boolean, isDropped: () => boolean): Promise<string | undefined> => {
        // A lost add of these words is tried again under its id, whatever has happened since: a queued copy could be the second.
        if (!hasSteerAttempt(threadId, words) && (!canAddToTurn || isHeld())) {
            queueNext(words, isHeld());

            return undefined;
        }

        const keep = [...boxTexts(), ...planChangesWords(planChangesOfThread(threadId))];
        const outcome = await addToTurn({ keep, send: sendHostMessage, threadId, words });

        if (outcome.kind === "added" || isDropped()) {
            return undefined;
        }

        dropSteer(threadId, outcome.steerId);

        if (outcome.kind === "turn_over") {
            queueNext(words, isHeld());

            return undefined;
        }

        return messages[outcome.error];
    };

    const send = async (requestId: string, answer: PermissionAnswer): Promise<void> => {
        const all = planChangesOfThread(threadId);
        const entry = all[requestId];
        const words = cleanPromptText(entry?.text ?? "");
        // Words go into the turn one send at a time, from a card or from the box.
        const isBusy = isAdding || Object.values(all).some((other) => other.isSending);

        if (entry === undefined || isBusy || words === "" || takesCommand(words)) {
            return;
        }

        const isHeld = watchForHold();
        const isDropped = () => planChangesOfThread(threadId)[requestId] === undefined;

        updatePlanChanges(threadId, requestId, { error: undefined, isSending: true });

        if (!entry.isDeclined) {
            const refusal = await decline(entry.request, answer);

            if (isDropped()) {
                return;
            }

            if (refusal !== undefined) {
                updatePlanChanges(threadId, requestId, { error: refusal, isSending: false });

                return;
            }

            updatePlanChanges(threadId, requestId, { isDeclined: true });
        }

        const error = await give(words, isHeld, isDropped);

        if (error !== undefined) {
            updatePlanChanges(threadId, requestId, { error, isSending: false });

            return;
        }

        closePlanChanges(threadId, requestId);
        onSent();
    };

    // A card stays while its field holds something to do, also once the list no longer has its request: a declined one, or one answered elsewhere.
    const gone = Object.values(entries)
        .filter((entry) => waiting?.every((request) => request.requestId !== entry.request.requestId) ?? true)
        .filter((entry) => entry.isDeclined || entry.isSending || cleanPromptText(entry.text) !== "")
        .map((entry) => entry.request);

    const changesFor = (request: PendingRequest): PlanChangesControls | undefined => {
        if (request.plan === undefined) {
            return undefined;
        }

        const { requestId } = request;
        const entry = entries[requestId];
        // Before the reads have answered since the mount, a request that is not listed may only be not read yet.
        const isGone = gone.includes(request) && (waiting !== undefined || loaded);

        return {
            field: entry && {
                error: entry.error,
                isBlocked: isAdding || isSending,
                isDeclined: entry.isDeclined,
                isGone,
                isSending: entry.isSending,
                text: entry.text,
            },
            onClose: () => {
                if (entry !== undefined && (entry.isDeclined || isGone) && cleanPromptText(entry.text) !== "") {
                    keepInBox(cleanPromptText(entry.text));
                }

                closePlanChanges(threadId, requestId);
            },
            onOpen: () => openPlanChanges(threadId, request),
            onSend: (answer: PermissionAnswer) => {
                // A send that is out holds the box's own Send back, so the mark is taken off whatever fails.
                send(requestId, answer).catch(() => updatePlanChanges(threadId, requestId, { isSending: false }));
            },
            onText: (words: string) => updatePlanChanges(threadId, requestId, { text: words }),
        };
    };

    return { changesFor, requests: [...(waiting ?? []), ...gone] };
};

export default usePlanChangeCards;
