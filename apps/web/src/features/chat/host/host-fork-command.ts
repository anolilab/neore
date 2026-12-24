/**
 * `/fork` in a coding agent's composer: the same "Fork here" as the button (`host-fork.tsx`, which asks for confirmation first), run from
 * the keyboard. The command is the app's own, so an agent that lists a command of the same name keeps it: its command is shown as it is
 * and typed text is sent to the agent as before. Pure, so the composer and its tests read the same rules.
 */

import type { AgentCommand } from "./host-slash";

/** Whether the agent lists a `fork` command of its own, by name and without regard to case. */
export const agentAdvertisesFork = (commands: ReadonlyArray<AgentCommand>): boolean => commands.some((command) => command.name.toLowerCase() === "fork");

/** Why a `/fork` is not run, in the order they are checked. */
export type HostForkRefusal = "busy" | "has_text" | "no_reply" | "starting" | "unsupported";

/**
 * What stops a `/fork` before the confirmation opens. `hasFinishedTurn` is whether the session has ended a turn: the agent has then
 * said something the new chat can continue from. The server decides the rest (a session it has no id for yet, a chat that is locked
 * or on a team the person left) and its refusal is shown when the fork is confirmed.
 */
export const hostForkRefusal = (state: {
    busy: boolean;
    hasFinishedTurn: boolean;
    hasText: boolean;
    starting: boolean;
    supported: boolean;
}): HostForkRefusal | undefined => {
    if (!state.supported) {
        return "unsupported";
    }

    if (state.hasText) {
        return "has_text";
    }

    if (state.starting) {
        return "starting";
    }

    if (state.busy) {
        return "busy";
    }

    return state.hasFinishedTurn ? undefined : "no_reply";
};
