/**
 * The arms of Neore's own agent: features (a tool, or the loop guard) that are OFF unless the eval switches them on, each judged by rule 6
 * of the plan as ONE arm (the whole feature on against off) on the tagged tasks of its slice, with success judged on the whole set.
 *
 * An arm reaches the agent as `NEORE_AGENT_ARMS`, a comma list in the environment of the plan, set here after the core built the plan (as the
 * model is): the model and the folder cannot set it, and a name the agent's build does not know ends its start, so a run can never be the
 * baseline under a feature's name. Nothing sets it by default and no person's setting does yet.
 */
import { reductionBarOf } from "./policy";
import type { SetName } from "./tasks";

/** The variable the agent reads the arms from (`device-core/src/agent/toolkit/mod.rs#Arms`). */
export const ARMS_VARIABLE = "NEORE_AGENT_ARMS";

export const ARM_NAMES = ["s4a", "s6"] as const;

export type ArmName = (typeof ARM_NAMES)[number];

export interface ArmDeclaration {
    /** What the reduction is measured in, on the arm's set: the plan names turns (tool calls plus one answer per prompt) and tokens. */
    metrics: ReadonlyArray<"tokens" | "turns">;
    /** The tagged set the reduction is judged on (`tasks.ts`); success is judged on `all`. The bar is that set's (`policy.ts`). */
    set: SetName;
    /**
     * Set when the arm's bar cannot be its verdict: how the arm is judged instead. The baseline file carries it on the comparison of this set
     * (when the feature agent has the arm on) and `describeArm` prints it. Written once, here.
     */
    judgedAs?: string;
}

export const ARMS: Record<ArmName, ArmDeclaration> = {
    s4a: { metrics: ["turns", "tokens"], set: "s4a" },
    // S6: a stop at the fifth repeat against a run to the cap of 50 calls is about an 80% reduction, so the 30% bar cannot fail. The 36% (turns) and
    // 44% (tokens) S0 computed for these four tasks are dry-run numbers at the fake agent's noise, not a measurement.
    s6: {
        judgedAs:
            "not by its bar (it cannot fail): (a) no false stop on the whole set's runs that succeed without the guard (`loopStopped` per run, counted per agent in each comparison); (b) success on the loop fixtures a change of approach can solve is no lower with the guard than without it, with its interval; (c) turns on the loop fixtures recorded, not a gate; and whole-set success no lower",
        metrics: ["turns"],
        set: "s6",
    },
};

/** What a run of the arm is judged on, as one line for the log: its set, its metrics and the bar of that set. */
export const describeArm = (arm: ArmName): string => {
    const { judgedAs, metrics, set } = ARMS[arm];

    if (judgedAs !== undefined) {
        return `arm ${arm}, on the ${set} tasks (${metrics.join(" and ")}): ${judgedAs}`;
    }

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
