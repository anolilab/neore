/** Where a run on the person's computer stands while its turn is live, for the person who waits for it. */
import type { Doc } from "../../_generated/dataModel";
import type { TaskComputerRun } from "../../tasks/validators";
import { isQuestionPauseId } from "./question-pause";

/** `undefined`: the turn is not live, or is not known yet. */
export const standingOfTurn = (turn: Doc<"persistentStreams"> | undefined): TaskComputerRun => {
    const threadId = turn?.threadId ?? null;

    if (turn?.hostWaitsUntil === undefined) {
        return { state: "running", threadId };
    }

    const onlyQuestions = turn.hostPendingPermissions?.every((entry) => isQuestionPauseId(entry)) === true;

    return { answerIn: onlyQuestions ? "chat" : "window", state: "waiting_for_person", threadId, until: turn.hostWaitsUntil };
};
