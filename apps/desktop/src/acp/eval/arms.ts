/**
 * The arms of Neore's own agent: features (a tool, or notes on a tool's result) that are OFF unless the eval switches them on, each judged by rule 6 of the plan as ONE
 * arm (all of it on against off) on the tagged tasks of its slice, with success judged on the whole set.
 *
 * An arm reaches the agent as `NEORE_AGENT_ARMS`, a comma list in the environment of the plan, set here after the core built the plan (as the
 * model is): the model and the folder cannot set it, and a name the agent's build does not know ends its start, so a run can never be the
 * baseline under a feature's name. Nothing sets it by default and no person's setting does yet.
 */
import { reductionBarOf } from "./policy";
import type { SetName } from "./tasks";

/** The variable the agent reads the arms from (`device-core/src/agent/toolkit/arms.rs#Arms`). */
export const ARMS_VARIABLE = "NEORE_AGENT_ARMS";

export const ARM_NAMES = ["s2", "s4a", "s4b"] as const;

export type ArmName = (typeof ARM_NAMES)[number];

export interface ArmDeclaration {
    /** What the reduction is measured in, on the arm's set: the plan names turns (tool calls plus one answer per prompt) and tokens. */
    metrics: ReadonlyArray<"tokens" | "turns">;
    /** The tagged set the reduction is judged on (`tasks.ts`); success is judged on `all`. The bar is that set's (`policy.ts`). */
    set: SetName;
}

export const ARMS: Record<ArmName, ArmDeclaration> = {
    // S2 judges its reduction on the WHOLE set, as success (plan rule 6: its notes apply to every task), so it has no tagged set.
    s2: { metrics: ["turns", "tokens"], set: "all" },
    s4a: { metrics: ["turns", "tokens"], set: "s4a" },
    s4b: { metrics: ["turns", "tokens"], set: "s4b" },
};

/** What a run of the arm is judged on, as one line for the log: its set, its metrics and the bar of that set. */
export const describeArm = (arm: ArmName): string => {
    const { metrics, set } = ARMS[arm];

    return `arm ${arm}: the reduction in ${metrics.join(" and ")} is judged on the ${set} tasks against a bar of ${String(Math.round(reductionBarOf(set) * 100))}%, success on all of them`;
};

export const isArmName = (value: unknown): value is ArmName => typeof value === "string" && (ARM_NAMES as ReadonlyArray<string>).includes(value);

/** A list of arm names, each known and none twice; the message names the one that is not. */
export const parseArms = (value: unknown, where: string): ArmName[] => {
    if (value === undefined) {
        return [];
    }

    if (!Array.isArray(value)) {
        throw new TypeError(`${where}: arms is a list of arm names (${ARM_NAMES.join(", ")})`);
    }

    const names = value as unknown[];
    const unknown = names.find((name) => !isArmName(name));

    if (unknown !== undefined) {
        throw new Error(`${where}: no arm named ${String(unknown)} (${ARM_NAMES.join(", ")})`);
    }

    if (new Set(names).size !== names.length) {
        throw new Error(`${where}: an arm is named twice`);
    }

    return names as ArmName[];
};

/** The environment the agent is given for these arms: nothing at all for none, so the default start is exactly as before. */
export const armEnvironment = (arms: ReadonlyArray<ArmName> | undefined): Record<string, string> =>
    arms === undefined || arms.length === 0 ? {} : { [ARMS_VARIABLE]: arms.join(",") };
