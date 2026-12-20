/**
 * Which agents may start on which platform: everywhere but Windows all of them, and on Windows only Neore's own agent, a
 * real executable that holds its own tree in a Job Object (`process.ts`). Kept apart from the spawner so the manager can
 * ask without importing it.
 */
import type { SpawnPlan } from "./types";

/** The name the core resolves to the host binary (S1c), or the binary's own name (`neore-host`, `neore-host.exe`). */
const FIRST_PARTY_COMMAND = /^(?:@neore-host|(?:.*[/\\])?neore-host(?:\.exe)?)$/i;

/**
 * Whether `plan` starts Neore's own agent: the host binary with exactly the argument `agent`. This is what makes Windows
 * a per-agent fact: the first-party agent is a real executable that holds its own tree, so it needs neither a shell nor a
 * process group. The core's `first_party` predicate replaces this match once it exists, and both say the same.
 */
export const isFirstPartyAgent = (plan: Pick<SpawnPlan, "args" | "command">): boolean =>
    plan.args.length === 1 && plan.args[0] === "agent" && FIRST_PARTY_COMMAND.test(plan.command);

/** Whether this plan may start on this platform: everything off Windows, only the first-party agent on it. */
export const agentSupported = (plan: Pick<SpawnPlan, "args" | "command">, platform: NodeJS.Platform = process.platform): boolean =>
    platform !== "win32" || isFirstPartyAgent(plan);

/** What the person is told when an agent cannot start on this platform; the one place that words it. */
export const UNSUPPORTED_ON_WINDOWS = "coding agents are not supported on Windows yet";

/** Throws {@link UNSUPPORTED_ON_WINDOWS} unless `plan` may start on this platform. */
export const requireSupported = (plan: Pick<SpawnPlan, "args" | "command">, platform: NodeJS.Platform = process.platform): void => {
    if (!agentSupported(plan, platform)) {
        throw new Error(UNSUPPORTED_ON_WINDOWS);
    }
};
