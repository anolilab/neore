/**
 * Which agents may start on which platform: everywhere but Windows all of them, and on Windows only Neore's own agent, a
 * real executable that holds its own tree in a Job Object (`process.ts`). Kept apart from the spawner so the manager can
 * ask without importing it.
 */
import type { SpawnPlan } from "./types";

/** What the desktop knows of whether an agent is Neore's own: the core's flag (`first_party` on the saved command and arguments), on a plan or on an agent of the core's view. */
export type FirstPartyFlag = Pick<SpawnPlan, "firstParty">;

/**
 * Whether this is Neore's own agent. The one definition on the desktop side, fed by the core's flag: nothing here compares a command or an argument, so the sentinel, the
 * resolved binary's name and the arguments the core appended can change without a second copy of the rule drifting.
 * This is what makes Windows a per-agent fact: the first-party agent is a real executable that holds its own tree, so it needs neither a shell nor a process group.
 */
export const isFirstPartyAgent = (agent: FirstPartyFlag): boolean => agent.firstParty;

/** Whether this agent may start on this platform: everything off Windows, only the first-party agent on it. */
export const agentSupported = (agent: FirstPartyFlag, platform: NodeJS.Platform = process.platform): boolean => platform !== "win32" || isFirstPartyAgent(agent);

/** What the person is told when an agent cannot start on this platform; the one place that words it. */
export const UNSUPPORTED_ON_WINDOWS = "coding agents are not supported on Windows yet";

/** Throws {@link UNSUPPORTED_ON_WINDOWS} unless `plan` may start on this platform. */
export const requireSupported = (plan: FirstPartyFlag, platform: NodeJS.Platform = process.platform): void => {
    if (!agentSupported(plan, platform)) {
        throw new Error(UNSUPPORTED_ON_WINDOWS);
    }
};
