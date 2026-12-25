/**
 * `pnpm --filter @neore/desktop eval:acp:first-party`, the second file: the real agent on the 60-turn scripted session of plan 046, S3a. The scripted
 * model (`long-session.ts`) holds a run of a long-session task to a small window and answers from a script of 60 tool calls; the real `neore-host agent`
 * runs it with the `s3a` arm off and on. Nothing here measures a model: it shows that folding, compaction and the size cap RUN, that the session then
 * fits the window, and that the tagged tasks' own checks pass, while with the arm off the same script goes over the window.
 *
 * Like `first-party.eval.ts` it needs the device-core addon and a host bundle, runs with no time limit (`vitest.eval.config.ts`), skips with the
 * reason where they are missing, and fails there when `NEORE_REQUIRE_FIRST_PARTY_EVAL=1` (the CI job sets it).
 */
import { describe, expect, it } from "vitest";

import { ARMS } from "./arms";
import { evalCommand } from "./command";
import { armIdOf, dryFirstPartyArm } from "./dry-run";
import { LONG_SESSION } from "./long-session";
import type { RunRecord } from "./runner";
import { isContextOverflow, runEval } from "./runner";
import type { ScriptedModel, SeenRequest } from "./scripted-model";
import { loadTasks, tasksOfSet } from "./tasks";
import { firstPartyUnavailable, mustRun, required, scratchFolders, unconfinedOk } from "./test-support";
import { toolProblem } from "./workspace";

const scratchFolder = scratchFolders();
const why = firstPartyUnavailable(scratchFolder);
const skipped = why === undefined ? "" : ` (skipped: ${why})`;
const long = tasksOfSet(loadTasks(), ARMS.s3a.set);
const runnable = long.filter((entry) => toolProblem(entry) === undefined);

/** A window no 60-call session of this script comes near: the agent with no arm finishes it. */
const ROOMY_WINDOW = 1_000_000;

interface Observed {
    records: RunRecord[];
    requests: SeenRequest[];
}

type Which = "off" | "on" | "roomy";

/**
 * The long-session tasks run once by the real agent against the scripted model: with the arm off (`first-party`) and on (`first-party-s3a`) under the
 * small window, and with the arm off under a roomy one (`first-party-roomy`), which shows that the script and the tasks' checks are sound without the arm.
 */
const observe = async (): Promise<Record<Which, Observed>> => {
    const models: Record<Which, ScriptedModel[]> = { off: [], on: [], roomy: [] };
    const options = { allowUnconfined: unconfinedOk, key: "sk-test-planted", tempRoot: scratchFolder("neore-eval-temp-") };
    const off = dryFirstPartyArm({
        ...options,
        onModel: (model) => {
            models.off.push(model);
        },
    });
    const on = dryFirstPartyArm({
        ...options,
        arms: ["s3a"],
        id: armIdOf("s3a"),
        onModel: (model) => {
            models.on.push(model);
        },
    });
    const roomy = dryFirstPartyArm({
        ...options,
        id: "first-party-roomy",
        onModel: (model) => {
            models.roomy.push(model);
        },
        windowTokens: ROOMY_WINDOW,
    });
    // The arm with no arm fails every long session by construction: `runEval` must record that as three failed runs in a row, never stop on it.
    const records = await runEval({ arms: [off, on, roomy], budget: { maxRuns: 30 }, requireCost: true, runs: 1, tasks: runnable });

    await Promise.all([off.close?.(), on.close?.(), roomy.close?.()]);

    const of = (arm: string, which: Which): Observed => {
        return { records: records.filter((record) => record.arm === arm), requests: models[which].flatMap((model) => model.requests()) };
    };

    return { off: of("first-party", "off"), on: of(armIdOf("s3a"), "on"), roomy: of("first-party-roomy", "roomy") };
};

/** Runs `make` the first time it is asked, and gives every later ask the same result: the three arms run once for all the tests below. */
const once = <T>(make: () => Promise<T>): (() => Promise<T>) => {
    let result: Promise<T> | undefined;

    return async () => {
        result ??= make();

        return result;
    };
};

const seen = once(observe);

describe("the s3a arm against the real agent on the 60-turn session", () => {
    it.runIf(mustRun)("is available here, so these tests cannot be skipped by accident", () => {
        expect(why).toBeUndefined();
    });

    it.skipIf(why !== undefined)(`passes the tagged tasks' own checks with the arm on, and with it off where the window is roomy${skipped}`, async () => {
        const { on, roomy } = await seen();

        expect(runnable.length).toBeGreaterThan(0);

        for (const records of [on.records, roomy.records]) {
            expect(records.filter((record) => !record.success).map((record) => `${record.arm} ${record.taskId}: ${record.detail ?? record.error ?? ""}`)).toEqual([]);
            expect(records).toHaveLength(runnable.length);
        }

        // The roomy window is never reached, so the agent with no arm was never refused: the script and the checks are sound without the arm.
        expect(roomy.requests.some((request) => request.refused)).toBe(false);
    });

    it.skipIf(why !== undefined)(`makes the calls the plan asks for: 60 tool calls in a session of at least three prompts${skipped}`, async () => {
        const { on, roomy } = await seen();

        for (const record of [...on.records, ...roomy.records]) {
            expect(record.toolCalls, `${record.arm} ${record.taskId}`).toBeGreaterThanOrEqual(LONG_SESSION.calls);
            expect(record.prompts, record.taskId).toBeGreaterThanOrEqual(3);
        }
    });

    it.skipIf(why !== undefined)(`with the arm on, never goes over the window, so no provider error: the session fits${skipped}`, async () => {
        const { on } = await seen();

        expect(on.requests.length).toBeGreaterThan(runnable.length * LONG_SESSION.calls);
        expect(on.requests.filter((request) => request.refused)).toEqual([]);
        expect(Math.max(...on.requests.map((request) => request.estimatedTokens ?? 0))).toBeLessThanOrEqual(LONG_SESSION.windowTokens);
    });

    it.skipIf(why !== undefined)(`with the arm on, folds old results, compacts the oldest messages and cuts an over-large result: each ran${skipped}`, async () => {
        const { on } = await seen();
        const results = on.requests.flatMap((request) => request.toolResults);

        // Folding: an older result shown as its note.
        expect(results.some((text) => text.startsWith("[folded: Read "))).toBe(true);
        // Compaction: the request that offers no tool and asks for a summary, and then a request whose conversation holds that summary: it was committed.
        expect(on.requests.some((request) => request.tools.length === 0)).toBe(true);
        expect(on.requests.some((request) => request.carriesSummary)).toBe(true);
        // The size cap: a result over the cap is its head, its tail and the path of the whole text.
        expect(results.some((text) => text.includes("bytes left out of the middle"))).toBe(true);
    });

    it.skipIf(why !== undefined)(`with the arm off, the same script under the same window goes over it: the provider refuses a request and the run fails with context_too_long${skipped}`, async () => {
        const { off } = await seen();

        // The model enforces the window: the agent without the arm sends the whole history until the provider refuses it. Its overflow backstop
        // (a retry with older results cut down) does not get this script through: every run ends in the failure, which the runner records as a failed run.
        expect(off.requests.some((request) => request.refused)).toBe(true);
        expect(off.records.map((record) => record.success)).toEqual(off.records.map(() => false));
        expect(off.records.every((record) => isContextOverflow(record.error))).toBe(true);
        expect(off.records).toHaveLength(runnable.length);

        // The arm's work is absent: nothing folded, no summary asked for, no result cut and filed.
        const results = off.requests.flatMap((request) => request.toolResults);

        expect(results.some((text) => text.startsWith("[folded:"))).toBe(false);
        expect(off.requests.some((request) => request.tools.length === 0)).toBe(false);
        expect(off.requests.some((request) => request.carriesSummary)).toBe(false);
        expect(results.some((text) => text.includes("bytes left out of the middle"))).toBe(false);
    });
});

describe("eval:acp with EVAL_ACP_ARM=s3a", () => {
    it.skipIf(why !== undefined)(`compares the agent as it is with the arm on, and the file carries S3a's verdict, the detectability and the reported metrics${skipped}`, async () => {
        const out = scratchFolder("neore-eval-out-");
        const { file } = await evalCommand({
            EVAL_ACP_AGENT_KIND: "first-party",
            EVAL_ACP_ARM: "s3a",
            ...(unconfinedOk && { EVAL_ACP_ALLOW_UNCONFINED: "1" }),
            EVAL_ACP_OUT: out,
            EVAL_ACP_RUNS: "1",
            EVAL_ACP_TASKS: runnable.map((entry) => entry.id).join(","),
        });
        const comparison = required(
            file.comparisons.find((entry) => entry.baseline === "first-party" && entry.feature === "first-party-s3a" && entry.set === "s3a"),
            "the s3a comparison",
        );
        const set = required(
            file.sets.find((entry) => entry.agent === "first-party" && entry.set === "s3a"),
            "the baseline's s3a set",
        );

        expect(file.agents.map((agent) => ("firstParty" in agent ? agent.firstParty?.arms : undefined))).toEqual([[], ["s3a"]]);
        // The scripted baseline fails every long session (context_too_long), the arm passes: a gain of 100 points on every task, said as a number and an interval.
        expect(set.failRate).toBe(1);
        expect(set.longSessionFailsAThird).toBe(true);
        expect(set.successGain).toMatchObject({ tasks: runnable.length });
        expect(comparison.successGain).toMatchObject({ difference: 1, kept: true });
        expect(comparison.successGain?.interval).toEqual({ high: 1, low: 1 });
        // One run per task on tasks the baseline always fails detects only differences above the 50 points the eval can gate on: the numbers stay, the verdict is not a gate.
        expect(comparison.successGain).toMatchObject({ gateable: false, verdict: "cannot-be-judged" });
        expect(comparison.successGain?.reasons.join(" ")).toContain("cannot detect a success difference below 50 points");
        // This run holds only the long-session tasks: success on the whole set was not measured.
        expect(comparison.successGain?.reasons.join(" ")).toContain("success on the whole set was not measured");
        expect(comparison.reported?.map((entry) => entry.metric)).toEqual(["turns", "tokens"]);
        expect(comparison.decisions).toEqual([]);
        expect(file.warning).toContain("DRY RUN");
    });
});
