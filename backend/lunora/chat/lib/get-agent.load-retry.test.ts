/**
 * A provider load that fails once must not stay failed: the next call loads again instead of replaying the rejection
 * until the isolate restarts.
 */
import { describe, expect, it, vi } from "vitest";

const buildAgents = vi.hoisted(() => vi.fn());

vi.mock("@neore/ai/providers", () => {
    return { buildAgents };
});

const { agentNameFor } = await import("./get-agent");

describe("loading the agents", () => {
    it("retries after a failed load", async () => {
        buildAgents.mockRejectedValueOnce(new Error("provider SDK failed to load")).mockResolvedValue({ "model-a": {} });

        await expect(agentNameFor("model-a")).rejects.toThrow("provider SDK failed to load");
        await expect(agentNameFor("model-a")).resolves.toBe("model-a");
        expect(buildAgents).toHaveBeenCalledTimes(2);
    });
});
