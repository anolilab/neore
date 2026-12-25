import type { LanguageModelV3 } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";

import { LastModelRequest } from "./last-model-request";

describe("the last request a run's model answered", () => {
    it("is what the last call sent, and nothing once a call failed, when a backup may have taken over", async () => {
        const doGenerate = vi.fn<LanguageModelV3["doGenerate"]>().mockResolvedValue({ content: [] } as never);
        const model = { doGenerate, modelId: "m", provider: "p" } as unknown as LanguageModelV3;
        const last = new LastModelRequest();
        const recorded = last.record(model);

        await recorded.doGenerate({ prompt: [{ content: "one", role: "system" }] });
        await recorded.doGenerate({ prompt: [{ content: "two", role: "system" }] });

        expect(last.get()).toMatchObject({ answer: { content: [] }, model, options: { prompt: [{ content: "two" }] } });

        doGenerate.mockRejectedValueOnce(new Error("overloaded"));
        await expect(recorded.doGenerate({ prompt: [] })).rejects.toThrow("overloaded");

        expect(last.get()).toBeUndefined();
    });
});
