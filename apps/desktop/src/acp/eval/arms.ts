/**
 * The arms of Neore's own agent: features (a tool, notes on a tool's result, the loop guard, or how it manages a long conversation) that are OFF unless the eval switches them on, each
 * judged by rule 6 of the plan as ONE arm (all of it on against off) on the tagged tasks of its slice, with success judged on the whole set. An
 * arm is judged on a reduction of turns or tokens, or (S3a) on a success difference with turns and tokens only reported (`policy.ts`), or
 * (S6, S7) by a rule of its own written in `judgedAs`.
 *
 * An arm reaches the agent as `NEORE_AGENT_ARMS`, a comma list in the environment of the plan, set here after the core built the plan (as the
 * model is): the model and the folder cannot set it, and a name the agent's build does not know ends its start, so a run can never be the
 * baseline under a feature's name. Nothing sets it by default and no person's setting does yet.
 */
import { BARS } from "./policy";
import type { Metric } from "./stats";
import { METRICS } from "./stats";
import type { SetName } from "./tasks";

/** The variable the agent reads the arms from (`device-core/src/agent/arms.rs#Arms`). */
export const ARMS_VARIABLE = "NEORE_AGENT_ARMS";

/** The same list as `Arms::parse` in the device core; `first-party.test.ts` and `agent/arms.rs` both check it against `packages/device-core/tests/common/arms.json`. */
export const ARM_NAMES = ["s2", "s3a", "s4a", "s4b", "s6", "s7", "s10", "s11", "s12"] as const;

export type ArmName = (typeof ARM_NAMES)[number];

export interface ArmDeclaration {
    /**
     * Set when the arm's bar cannot be its verdict: how the arm is judged instead. The baseline file carries it on the comparison of this set
     * (when the feature agent has the arm on) and `describeArm` prints it. Written once, here.
     */
    judgedAs?: string;
    /** What is measured on the arm's set: the plan names turns (tool calls plus one answer per prompt) and tokens. A reduction of them is the arm's bar, or (S3a) they are only reported. */
    metrics: ReadonlyArray<Metric>;
    /** The tagged set the reduction is judged on (`tasks.ts`); success is judged on `all`. The bar is that set's (`policy.ts`). */
    set: SetName;
}

export const ARMS: Record<ArmName, ArmDeclaration> = {
    // S2 judges its reduction on the WHOLE set, as success (plan rule 6: its notes apply to every task), so it has no tagged set.
    s2: { metrics: METRICS, set: "all" },
    s3a: { metrics: METRICS, set: "s3a" },
    s4a: { metrics: METRICS, set: "s4a" },
    s4b: { metrics: METRICS, set: "s4b" },
    // S6: a stop at the fifth repeat against a run to the cap of 50 calls is about an 80% reduction, so the 30% bar cannot fail. The 36% (turns) and
    // 44% (tokens) S0 computed for these four tasks are dry-run numbers at the fake agent's noise, not a measurement.
    s6: {
        judgedAs:
            "not by its bar (it cannot fail): (a) no false stop on the whole set's runs that succeed without the guard (`loopStopped` per run, counted per agent in each comparison); (b) success on the loop fixtures a change of approach can solve is no lower with the guard than without it, with its interval; (c) turns on the loop fixtures recorded, not a gate; and whole-set success no lower",
        metrics: ["turns"],
        set: "s6",
    },
    // S7 adds one paragraph to the system prompt, so turns and tokens cannot be its verdict: it is judged on success. Like every arm it is
    // kept only by the owner's decision, with the numbers shown.
    s7: {
        judgedAs:
            "not by a reduction bar (a paragraph in the prompt is not meant to save turns): success on the exercises where agents differ, measured on its own with repeats and an interval, and whole-set success no lower; turns and tokens are only reported. Never kept without the owner's decision",
        metrics: METRICS,
        set: "all",
    },
    // S10 reads the project's instruction files again when one changes mid-session. It changes nothing for a run whose files never change, so it
    // can only matter on tasks that edit them; it is judged on success and kept only by the owner's decision.
    s10: {
        judgedAs:
            "not by a reduction bar (it changes nothing while the instruction files stay as they were): success on tasks that edit an instruction file during the run, measured on its own, and whole-set success no lower; turns and tokens are only reported. Never kept without the owner's decision",
        metrics: METRICS,
        set: "all",
    },
    // S11 lets a message sent while a turn runs reach the model at the next safe point. A run with no message sent mid-turn is exactly as before,
    // so it is judged on the scenarios that send one, by the final check, never on turns; kept only by the owner's decision.
    s11: {
        judgedAs:
            "not by a reduction bar (a run that sends nothing mid-turn is byte for byte the baseline): the final check of the scenarios that send a message while the agent works, measured on its own, and whole-set success no lower; turns and tokens are only reported. Never kept without the owner's decision",
        metrics: METRICS,
        set: "all",
    },
    // S12 runs the project's own formatter on a file right after an edit has written it (only where the person was shown the command). A run with no
    // formatter in its project is byte for byte the baseline, so it is judged on success, by what the formatted file is worth to the task's own check.
    s12: {
        judgedAs:
            "not by a reduction bar (a project with no formatter of its own is byte for byte the baseline): the final check of the tasks whose project has a formatter config, measured on its own, and whole-set success no lower; turns and tokens are only reported. Never kept without the owner's decision",
        metrics: METRICS,
        set: "all",
    },
};

/** What a run of the arm is judged on, as one line for the log: its set, its metrics and the bar of that set. */
export const describeArm = (arm: ArmName): string => {
    const { judgedAs, metrics, set } = ARMS[arm];

    if (judgedAs !== undefined) {
        return `arm ${arm}, on the ${set} tasks (${metrics.join(" and ")}): ${judgedAs}`;
    }

    const bar = BARS[set];

    return bar.kind === "reduction"
        ? `arm ${arm}: the reduction in ${metrics.join(" and ")} is judged on the ${set} tasks against a bar of ${String(Math.round(bar.value * 100))}%, success on all of them`
        : `arm ${arm}: the paired success difference is judged on the ${set} tasks against a bar of ${String(Math.round(bar.value * 100))} points (and ${metrics.join(" and ")} are only reported), success on all of them`;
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
