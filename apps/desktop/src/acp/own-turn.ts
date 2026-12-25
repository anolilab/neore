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

/** How many acts wait while one turn ends and the next has not begun: past it the oldest turn takes them, as it takes what it flushes late. */
export const MAX_HELD_ACTS = 256;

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
