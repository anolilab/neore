import type { GatewayModel } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import findModelById from "./find-model-by-id";

const listed = [{ id: "openai/gpt-5.1", name: "GPT-5.1" }] as GatewayModel[];

describe(findModelById, () => {
    it("finds the model that now runs a retired id, so the picker never asks for a choice that was made", () => {
        expect(findModelById(listed, "openai/o3")?.name).toBe("GPT-5.1");
    });

    it("finds a retired id a list still names itself, and nothing for one it does not have", () => {
        expect(findModelById([{ id: "openai/o3", name: "o3" }] as GatewayModel[], "openai/o3")?.name).toBe("o3");
        expect(findModelById(listed, "vendor/unlisted")).toBeUndefined();
        expect(findModelById(listed, undefined)).toBeUndefined();
    });
});
