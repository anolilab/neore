/**
 * What Claude Code and Codex used on this computer in the five hours of their plan's limit (`apps/desktop/src/agent-usage/window.ts`, capability
 * `agent-usage-window`). The answer comes from the shell and stays in this page. Apart from `bridge.ts` so it stays off the first load.
 */
import * as z from "zod";

import { getNative, hasNativeCapability } from "./bridge";

const modelSchema = z.object({
    /** At list prices; absent without a price for the model. */
    costMicrodollars: z.number().nonnegative().optional(),
    model: z.string(),
    tokens: z.number().nonnegative(),
});

const useSchema = z.object({
    agent: z.enum(["claude", "codex"]),
    /** Epoch ms, as `to`. */
    from: z.number(),
    /** The plans it belongs to, as `NativeAgentQuota.id` names them; none before the agent reported one. */
    ids: z.array(z.string()),
    /** Some of the agent's logs could not be read: it may be more. */
    isPartial: z.boolean(),
    /** The limit whose window it is, by the ids of `NativeAgentQuota`; absent where the logs settled the window. */
    limit: z.object({ id: z.string(), meter: z.string(), pool: z.string() }).optional(),
    models: z.array(modelSchema),
    to: z.number(),
});

export type NativeAgentWindowUse = z.infer<typeof useSchema>;

/** Empty while the person has the reading of the logs switched off. Throws when the shell cannot say now. */
export const readAgentUsageWindow = async (): Promise<NativeAgentWindowUse[]> => {
    const native = getNative();

    if (!hasNativeCapability("agent-usage-window") || typeof native?.agentUsageWindow !== "function") {
        return [];
    }

    const answer = await native.agentUsageWindow();

    return Array.isArray(answer) ? answer.flatMap((entry: unknown) => useSchema.safeParse(entry).data ?? []) : [];
};
