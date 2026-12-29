/**
 * The resets a ChatGPT plan gives the Codex agents of this computer (`apps/desktop/src/acp/codex-resets.ts`, capability `agent-resets`).
 * The shell asks Codex, and asks the person before one is used. Apart from `bridge.ts` so it stays off the first load.
 */
import * as z from "zod";

import { getNative, hasNativeCapability } from "./bridge";

const resetsSchema = z.object({
    expiresAt: z.number().optional(),
    /** The agent, as `NativeAgentQuota.id` names it. */
    id: z.string(),
    /** One was sent and nobody knows what became of it: the next try asks about that one. */
    isOpen: z.boolean(),
    label: z.string(),
    left: z.int().nonnegative(),
});

/** `unanswered`: it was sent, and nobody knows what became of it. An answer of a newer shell that this page cannot read counts as that. */
const outcomeSchema = z.enum(["already_used", "busy", "cancelled", "no_reset", "nothing_to_reset", "unanswered", "used"]).catch("unanswered");

export type NativeAgentResets = z.infer<typeof resetsSchema>;
export type NativeResetOutcome = z.infer<typeof outcomeSchema>;

export const readAgentResets = async (): Promise<NativeAgentResets[]> => {
    const native = getNative();

    if (!hasNativeCapability("agent-resets") || typeof native?.agentResets !== "function") {
        return [];
    }

    const answer = await native.agentResets();

    return Array.isArray(answer) ? answer.flatMap((entry: unknown) => resetsSchema.safeParse(entry).data ?? []) : [];
};

/** Throws only when no reset was used and no earlier try is open. */
export const runAgentReset = async (id: string): Promise<NativeResetOutcome> => {
    const native = getNative();

    if (!hasNativeCapability("agent-resets") || typeof native?.useAgentReset !== "function") {
        throw new Error("agent-resets: not available");
    }

    return outcomeSchema.parse(await native.useAgentReset(id));
};
