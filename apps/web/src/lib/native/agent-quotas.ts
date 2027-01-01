/**
 * What each coding agent of this computer last said is used of its account's plan (`apps/desktop/src/acp/quota.ts`, capability
 * `agent-quotas`). The answer comes from the shell and stays in this page. Apart from `bridge.ts` so it stays off the first load.
 */
import * as z from "zod";

import { getNative, hasNativeCapability } from "./bridge";

/** The agent's own name of a pool or a limit. Absent from a shell that does not send it yet. */
const idSchema = z.string().optional().catch(undefined);

const meterSchema = z.object({
    id: idSchema,
    label: z.string().optional(),
    resetsAt: z.number().optional(),
    status: z.enum(["exceeded", "ok", "warning"]).optional().catch(undefined),
    usedPercent: z.number().min(0).max(100).optional(),
    /** Absent from a shell that does not send it yet, and from an agent that does not say. */
    windowMs: z.number().positive().optional().catch(undefined),
});

const poolSchema = z.object({ id: idSchema, label: z.string().optional(), meters: z.array(meterSchema) });

const quotaSchema = z.object({
    agentKey: z.string(),
    agentLabel: z.string(),
    at: z.number(),
    /** Tells the same agent on two computers apart. */
    id: z.string(),
    place: z.string().optional(),
    pools: z.array(poolSchema),
});

export type NativeAgentQuota = z.infer<typeof quotaSchema>;

/** The share of a limit that is left, 0 to 1; undefined when the agent only said whether the limit is reached. */
export const leftOfMeter = (meter: NativeAgentQuota["pools"][number]["meters"][number]): number | undefined => {
    // The agent knows best when its limit is reached, whatever the share it rounds to.
    const usedPercent = meter.status === "exceeded" ? 100 : meter.usedPercent;

    return usedPercent === undefined ? undefined : 1 - usedPercent / 100;
};

/** One name for a limit of an agent's plan: by the agent's own ids, or by its place in the report where there are none. */
export const agentLimitKey = (pool: string, meter: string): string => `${pool}:${meter}`;

/** Throws when the shell's call fails, so the view can say so; an entry of a newer shell that this page cannot read is left out. */
export const readAgentQuotas = async (): Promise<NativeAgentQuota[]> => {
    const native = getNative();

    if (!hasNativeCapability("agent-quotas") || typeof native?.agentQuotas !== "function") {
        return [];
    }

    const answer = await native.agentQuotas();

    return Array.isArray(answer) ? answer.flatMap((entry: unknown) => quotaSchema.safeParse(entry).data ?? []) : [];
};
