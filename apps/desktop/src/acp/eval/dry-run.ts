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
import type { ArmName } from "./arms";
import type { FirstPartyArm, FirstPartySettings } from "./first-party";
import { firstPartyArm } from "./first-party";
import { longSessionRoutes } from "./long-session";
import type { EvalArm } from "./runner";
import { hashOf } from "./runner";
import type { ScriptedModel, ScriptedModelOptions } from "./scripted-model";
import { startScriptedModel } from "./scripted-model";
import type { EvalTask } from "./tasks";
import { removeQuietly } from "./workspace";

export interface DryArmSettings {
    /** Scales the number of tool calls (0.8 is 20% fewer). */
    callScale: number;
    /** The agent never ends its first turn: the run reaches the prompt limit. */
    hangs?: boolean;
    id: string;
    /** Chance the reference answer is written on a long-session task. */
    longSuccess: number;
    /** The prompts (from 0) whose turn ends as a loop guard ends one: the fake agent answers them with its typed reason. */
    loopStops?: ReadonlyArray<number>;
    /** The agent reports no cost in dollars, as a third-party agent does (the metering proxy knows it). */
    noCost?: boolean;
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
                FAKE_AGENT_EVAL_LOOP_STOPS: (settings.loopStops ?? []).join(","),
                ...(settings.hangs === true && { FAKE_AGENT_EVAL_HANG: "1" }),
                ...(settings.noCost === true && { FAKE_AGENT_EVAL_NO_COST: "1" }),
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

/**
 * The dry run of Neore's own agent on the long-session tasks (tagged `s3a`) is the 60-call scripted session with a small window (`long-session.ts`),
 * so that folding, compaction and the size cap have something to do when the `s3a` arm is on; every other task runs its short script.
 */
export type DryFirstPartySettings = FirstPartySettings & {
    /** The arm switched on for this agent (`arms.ts`); none by default. */
    arms?: ReadonlyArray<ArmName>;
    /** The arm's id in the file; `first-party` by default. */
    id?: string;
    /** A scripted model that does not change approach when told to (`scripted-model.ts`): a loop is taken to the end of the script, or to the guard's stop. */
    ignoreWarnings?: boolean;
    /** The fake key handed to the agent through its keys line; the scripted model sees it as a bearer token. */
    key?: string;
    label?: string;
    /** How a loop fixture's loop goes on (`scripted-model.ts`). */
    loop?: ScriptedModelOptions["loop"];
    /** What the scripted model's list answers (`scripted-model.ts`). The route's price always prices the route's model: the agent starts it as a typed id, which replaces its list entry. */
    models?: ScriptedModelOptions["models"];
    /** Called with the scripted model once it is up, so a test can read what it was asked. */
    onModel?: (model: ScriptedModel) => void;
    /** The window of the long session in tokens (`long-session.ts`); a large one lets the agent with no arm finish the same script. */
    windowTokens?: number;
};

/**
 * The dry run of the first-party agent: the real `neore-host agent`, started through the core's spawn plan (`first-party.ts`), talking to a
 * scripted model on 127.0.0.1 that writes each task's reference answer through the agent's own tools. No key, no model, no network beyond
 * the loopback; the numbers it produces still say nothing about the agent, only that the whole start path and the checks work.
 */
export const dryFirstPartyArm = (settings: DryFirstPartySettings = {}): FirstPartyArm => {
    const { id, ignoreWarnings, key = "sk-dry-run-key", label, loop, models, onModel, windowTokens, ...own } = settings;
    let started: Promise<ScriptedModel> | undefined;
    const start = async (): Promise<ScriptedModel> => {
        const running = await startScriptedModel({
            custom: longSessionRoutes(windowTokens === undefined ? {} : { windowTokens }),
            ...(models !== undefined && { models }),
            ...(ignoreWarnings !== undefined && { ignoreWarnings }),
            ...(loop !== undefined && { loop }),
        });

        onModel?.(running);

        return running;
    };
    const model = async (): Promise<ScriptedModel> => {
        started ??= start();

        return started;
    };

    return firstPartyArm({
        ...own,
        endpoint: async ({ task, workdir }) => {
            const running = await model();

            return running.route(task, workdir);
        },
        id: id ?? "first-party",
        key,
        label: label ?? "Neore's own agent (scripted model)",
        onClose: async () => {
            const running = await started;

            started = undefined;
            await running?.close();
        },
        route: { model: "scripted", price: { inputPerMillion: 1, outputPerMillion: 4 }, provider: "openai" },
    });
};

export const dryArms = (settings: ReadonlyArray<DryArmSettings> = DEFAULT_DRY_ARMS): EvalArm[] => settings.map((entry) => dryArm(entry));

/** The id of the arm with `arm` switched on, beside the agent without it. */
export const armIdOf = (arm: ArmName): string => `first-party-${arm}`;

/**
 * The two arms of an arm's dry run: Neore's own agent as it is (`first-party`) and with `arm` switched on, each its own real agent behind
 * its own scripted model. Compared by rule 6 on the arm's tagged set (`command.ts`); the numbers are the scripted model's, not a measurement.
 */
export const dryArmPair = (arm: ArmName, settings: DryFirstPartySettings = {}): [FirstPartyArm, FirstPartyArm] => [
    dryFirstPartyArm(settings),
    dryFirstPartyArm({ ...settings, arms: [arm], id: armIdOf(arm), label: `Neore's own agent (scripted model), arm ${arm} on` }),
];
