import { enabledModelOf, MODEL_LOOKUP, RETIRED_MODEL_ALIASES, requiresPaidPlan } from "@neore/ai/models";
import { describe, expect, it, vi } from "vitest";

import { isTaskModelAllowed } from "../../tasks/logic";
import { type AutoGate, shouldRouteAuto } from "./auto-model";
import { addsBackupTwice, backupFilterRejection, eligibleBackupModel, eligibleBackupModels } from "./backup-model";

vi.mock("./gateway-client", () => {
    return { routeViaGateway: vi.fn() };
});
vi.mock("./agent-run", () => {
    return { canRunPaidModel: vi.fn() };
});

const RETIRED = Object.entries(RETIRED_MODEL_ALIASES);

/** A saved id for a model its provider removed must behave, in every check that reads its row, as the model that runs it. */
describe.each(RETIRED)("retired model id %s", (retired, replacement) => {
    it("is as free as the model that runs it, and enabled, where a plan or an action reads it", () => {
        expect(requiresPaidPlan({ id: retired })).toBe(requiresPaidPlan({ id: replacement }));
        expect(enabledModelOf(retired, { mode: "text" })?.id).toBe(replacement);
    });

    it("is accepted where a task, skill or sub-agent role names its model", () => {
        expect(isTaskModelAllowed(retired, (id) => MODEL_LOOKUP.get(id))).toBe(true);
    });

    it("is one backup with the model that runs it, and never a backup of that model", () => {
        expect(eligibleBackupModels([retired, replacement], "openai/gpt-4.1").map((row) => row.id)).toStrictEqual([replacement]);
        expect(eligibleBackupModel(retired, replacement)).toBeUndefined();
        expect(eligibleBackupModel(replacement, retired)).toBeUndefined();
    });

    it("is refused by a filter rule that blocks the model that runs it", () => {
        const row = MODEL_LOOKUP.get(retired)!;

        expect(backupFilterRejection(row, { blockedModels: [replacement] })).not.toBeNull();
    });

    it("keeps an Auto thread routing when the client still sends the old id and the thread holds the new one, or the reverse", () => {
        const gate = (requestedModel: string | undefined, threadModel: string): AutoGate => {
            return {
                currentModel: replacement,
                isAnonymous: false,
                pinnedByBotOrSkill: false,
                prompt: "hello",
                requestedModel,
                thread: { autoModel: true, model: threadModel, userId: "user-1" },
                userId: "user-1",
            };
        };

        expect(shouldRouteAuto(gate(retired, replacement))).toBe(true);
        expect(shouldRouteAuto(gate(replacement, retired))).toBe(true);
        expect(shouldRouteAuto(gate(retired, retired))).toBe(true);
        expect(shouldRouteAuto(gate("cf-gpt-oss-120b", retired))).toBe(false);
    });
});

describe("addsBackupTwice", () => {
    it("refuses adding a model another entry already stands for, in either spelling", () => {
        expect(addsBackupTwice(["cf-kimi-k2.5", "cf-qwen3.8-27b"], ["cf-qwen3.8-27b"])).toBe(true);
        expect(addsBackupTwice(["cf-qwen3.8-27b", "cf-kimi-k2.5"], ["cf-kimi-k2.5"])).toBe(true);
        expect(addsBackupTwice(["cf-kimi-k2.5", "cf-gpt-oss-120b"], ["cf-gpt-oss-120b"])).toBe(false);
    });

    it("leaves a saved list that already holds two names of one model free to be reordered or shortened", () => {
        expect(addsBackupTwice(["cf-nemotron-3-120b", "cf-kimi-k2.5"], [])).toBe(false);
    });
});
