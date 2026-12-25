/**
 * What an agent does between turns: a background command ended, a timer of its own ran out, a child reported back. The protocol has a turn
 * only for a prompt, so the session opens one itself at the agent's first act (`session.ts#startOwnTurn`): the thread shows the work, and a
 * permission request in it is asked like any other. No answer ends such a turn, so it ends when the agent has been quiet for a while.
 */
import { contentText } from "./child-updates";

/** The agent said something last: that is how it ends. */
const QUIET_AFTER_TEXT_MS = 5000;
/** It thought or used a tool last, so its model is likely working on what comes next, which no update announces. */
const QUIET_AFTER_WORK_MS = 30_000;

/** A call or a command still runs. Long, since a build prints nothing for minutes, and bounded, since an agent may never report the end of a call. */
const QUIET_WHILE_WORKING_MS = 10 * 60_000;

export interface OwnTurnTimes {
    afterText: number;
    afterWork: number;
    whileWorking: number;
}

export const OWN_TURN_TIMES: OwnTurnTimes = { afterText: QUIET_AFTER_TEXT_MS, afterWork: QUIET_AFTER_WORK_MS, whileWorking: QUIET_WHILE_WORKING_MS };

/**
 * An agent that keeps acting with nobody there (a watcher that prints a line now and then) would fill the chat with short turns, each a divider and a
 * reply. After this many in a row the quiet that ends one is longer, so what it does gathers in fewer.
 */
const SHORT_TURNS_IN_A_ROW = 20;
const QUIET_IN_A_ROW_MS = 2 * 60_000;

/** The next act after this begins a new turn, well before the backend's own bound on a turn (`HOST_TURN_MAX_MS`), which would stop the agent. */
export const MAX_OWN_TURN_MS = 60 * 60_000;

/** The turns of the agent's own the window keeps: they come without the person, so nothing else bounds them. */
export const MAX_KEPT_OWN_TURNS = 50;

/** How long the agent must be quiet for its turn to be over. `inARow`: its own turns since the last prompt, this one included. */
export const quietMs = (times: OwnTurnTimes, now: { inARow: number; isWorking: boolean; spokeLast: boolean }): number => {
    if (now.isWorking) {
        return times.whileWorking;
    }

    const quiet = now.spokeLast ? times.afterText : times.afterWork;

    return now.inARow > SHORT_TURNS_IN_A_ROW ? Math.max(quiet, QUIET_IN_A_ROW_MS) : quiet;
};

/** How many acts wait while one turn ends and the next has not begun: past it the oldest turn takes them, as it takes what it flushes late. */
export const MAX_HELD_ACTS = 256;

/** Whether an update is a piece of what the agent says or thinks, blank or not: pieces keep their order. */
export const isChunk = ({ sessionUpdate }: Record<string, unknown>): boolean => sessionUpdate === "agent_message_chunk" || sessionUpdate === "agent_thought_chunk";

/**
 * Whether an update is the agent acting, and so begins a turn when none runs. A late report of a call that is known is about the turn that made it, and a
 * plan, usage or options alone are the agent's state. `isKnownCall`: the call the update names was seen before.
 */
export const isAct = (update: Record<string, unknown>, isKnownCall: boolean): boolean => {
    switch (update.sessionUpdate) {
        case "agent_message_chunk":
        case "agent_thought_chunk": {
            return contentText(update.content).trim() !== "";
        }
        case "tool_call": {
            return true;
        }
        case "tool_call_update": {
            return !isKnownCall;
        }
        default: {
            return false;
        }
    }
};
