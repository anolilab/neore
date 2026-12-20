/**
 * The dry run: the whole pipeline (fixtures, runner, checks, statistics, baseline file) driven by the scripted fake agent
 * (`acp/testing/fake-agent.mjs`, eval mode) instead of a real agent. It costs nothing, calls no model and no network.
 *
 * The fake agent makes a seeded number of tool calls per prompt, reports usage and a cost after each, and on the last prompt,
 * with a seeded chance, writes the task's reference solution over the working copy, so the task's REAL check decides whether
 * the run succeeded. The numbers it produces are noise around the settings below: they say the pipeline works, not how any
 * agent performs, which is why a dry-run file says so on its first line and is written outside the repository by default.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { fakeAgentPlan } from "../testing/fake-agent-plan";
import type { EvalArm } from "./runner";
import { hashOf } from "./runner";
import type { EvalTask } from "./tasks";
import { removeWorkdir } from "./workspace";

export interface DryArmSettings {
    /** Scales the number of tool calls (0.8 is 20% fewer). */
    callScale: number;
    id: string;
    /** Chance the reference answer is written on a long-session task. */
    longSuccess: number;
    /** Chance the reference answer is written on any other task. */
    success: number;
}

/** A baseline and a feature arm that differs by a plausible gain, so the comparison has something to find. */
export const DEFAULT_DRY_ARMS: ReadonlyArray<DryArmSettings> = [
    { callScale: 1, id: "baseline", longSuccess: 0.5, success: 0.85 },
    { callScale: 0.8, id: "feature", longSuccess: 0.75, success: 0.88 },
];

/** A number in [0, 1) that is the same for the same text: tasks differ from one another, and the same task always alike. */
const unitOf = (text: string): number => hashOf(text) / 4_294_967_296;

const callsPerPrompt = (task: EvalTask): number => {
    if (task.tags.includes("s3a")) {
        return 18;
    }

    return task.tags.includes("s6") ? 14 : 6;
};

/** The mean tool calls per prompt for a task: long sessions and loops use many, and tasks differ from one another. */
export const baseCallsOf = (task: EvalTask): number => callsPerPrompt(task) * (0.7 + 0.6 * unitOf(task.id));

export const dryArm = (settings: DryArmSettings): EvalArm => {
    return {
        id: settings.id,
        label: `Fake agent (${settings.id})`,
        spawn: ({ seed, task, workdir }) => {
            const logFolder = mkdtempSync(path.join(tmpdir(), "neore-eval-log-"));
            const env = {
                FAKE_AGENT_EVAL: "1",
                FAKE_AGENT_EVAL_CALLS: String(baseCallsOf(task) * settings.callScale),
                FAKE_AGENT_EVAL_PROMPTS: String(task.prompts.length),
                FAKE_AGENT_EVAL_SEED: String(seed),
                FAKE_AGENT_EVAL_SOLUTION: path.join(task.dir, "solution"),
                FAKE_AGENT_EVAL_SUCCESS: String(task.tags.includes("s3a") ? settings.longSuccess : settings.success),
            };

            return {
                dispose: () => {
                    removeWorkdir(logFolder);
                },
                plan: fakeAgentPlan({ cwd: workdir, env, logFile: path.join(logFolder, "agent.log") }),
            };
        },
    };
};

export const dryArms = (settings: ReadonlyArray<DryArmSettings> = DEFAULT_DRY_ARMS): EvalArm[] => settings.map((entry) => dryArm(entry));
