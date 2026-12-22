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
import type { FirstPartyArm, FirstPartySettings } from "./first-party";
import { firstPartyArm } from "./first-party";
import type { EvalArm } from "./runner";
import { hashOf } from "./runner";
import type { ScriptedModel, ScriptedModelOptions } from "./scripted-model";
import { startScriptedModel } from "./scripted-model";
import type { EvalTask } from "./tasks";
import { removeQuietly } from "./workspace";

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
        describe: () => {
            return { id: settings.id, kind: "fake", label: `Fake agent (${settings.id})` };
        },
        id: settings.id,
        kind: "fake",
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
                    removeQuietly(logFolder);
                },
                plan: fakeAgentPlan({ cwd: workdir, env, logFile: path.join(logFolder, "agent.log") }),
            };
        },
    };
};

export type DryFirstPartySettings = FirstPartySettings & {
    /** The fake key handed to the agent through its keys line; the scripted model sees it as a bearer token. */
    key?: string;
    /** What the scripted model's list answers (`scripted-model.ts`). The route's price always prices the route's model: the agent starts it as a typed id, which replaces its list entry. */
    models?: ScriptedModelOptions["models"];
    /** Called with the scripted model once it is up, so a test can read what it was asked. */
    onModel?: (model: ScriptedModel) => void;
};

/**
 * The dry run of the first-party agent: the real `neore-host agent`, started through the core's spawn plan (`first-party.ts`), talking to a
 * scripted model on 127.0.0.1 that writes each task's reference answer through the agent's own tools. No key, no model, no network beyond
 * the loopback; the numbers it produces still say nothing about the agent, only that the whole start path and the checks work.
 */
export const dryFirstPartyArm = (settings: DryFirstPartySettings = {}): FirstPartyArm => {
    const { key = "sk-dry-run-key", models, onModel, ...own } = settings;
    let started: Promise<ScriptedModel> | undefined;
    const start = async (): Promise<ScriptedModel> => {
        const running = await startScriptedModel(models === undefined ? {} : { models });

        onModel?.(running);

        return running;
    };
    const model = async (): Promise<ScriptedModel> => {
        started ??= start();

        return started;
    };

    return firstPartyArm({
        ...own,
        endpoint: async ({ task }) => {
            const running = await model();

            return running.route(task);
        },
        id: "first-party",
        key,
        label: "Neore's own agent (scripted model)",
        onClose: async () => {
            const running = await started;

            started = undefined;
            await running?.close();
        },
        route: { model: "scripted", price: { inputPerMillion: 1, outputPerMillion: 4 }, provider: "openai" },
    });
};

export const dryArms = (settings: ReadonlyArray<DryArmSettings> = DEFAULT_DRY_ARMS): EvalArm[] => settings.map((entry) => dryArm(entry));
