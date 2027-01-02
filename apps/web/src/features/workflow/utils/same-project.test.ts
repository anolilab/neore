import { beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkflowStore } from "../stores/workflow-store";
import { onSameWorkflow } from "./same-project";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

describe("work that ends in the canvas", () => {
    beforeEach(() => {
        useWorkflowStore.getState().reset();
        useWorkflowStore.getState().setProjectId("one");
    });

    it("says the canvas is the same when no other workflow was opened meanwhile", async () => {
        expect(await onSameWorkflow(async () => "generated")).toEqual({ isSame: true, result: "generated" });
    });

    it("says it is not when another workflow was opened while it ran", async () => {
        const answer = await onSameWorkflow(async () => {
            await Promise.resolve();
            useWorkflowStore.getState().setProjectId("two");

            return "generated";
        });

        expect(answer).toEqual({ isSame: false, result: "generated" });
    });
});
