/**
 * What the coding agents of this computer use, now or in the past week (`apps/desktop/src/device/usage/view.ts`, capability `usage`). The
 * answer comes from the shell and stays in this page. Apart from `bridge.ts` so it stays off the first load.
 */
import * as z from "zod";

import { getNative } from "./bridge";

const shareSchema = z.object({ cpu: z.number(), memoryKb: z.number() });
const kindSchema = z.enum(["cpu", "memory"]);

const programSchema = z.object({
    ...shareSchema.shape,
    name: z.string(),
    pid: z.number(),
    ppid: z.number(),
    readRate: z.number().optional(),
    startedAt: z.number(),
    writeRate: z.number().optional(),
});

const sessionSchema = z.object({
    ...shareSchema.shape,
    agentName: z.string().optional(),
    id: z.string(),
    isBusy: z.boolean(),
    isLeft: z.boolean(),
    programs: z.array(programSchema),
});

const nowSchema = z.object({
    app: z.object({ ...shareSchema.shape, programs: z.array(programSchema) }),
    at: z.number(),
    computer: z.object({ ...shareSchema.shape, totalMemoryKb: z.number().positive() }),
    kind: z.literal("now"),
    sessions: z.array(sessionSchema),
    short: z.array(kindSchema),
});

const heaviestSchema = z.object({ ...shareSchema.shape, name: z.string(), sessionId: z.string().optional() });
const sessionShareSchema = z.object({ ...shareSchema.shape, id: z.string(), isLeft: z.boolean() });

const momentSchema = z.object({
    ...shareSchema.shape,
    app: shareSchema,
    from: z.number(),
    programs: z.array(heaviestSchema),
    sessions: z.array(sessionShareSchema),
    to: z.number(),
});

const slowSchema = z.object({
    areOthersMore: z.boolean(),
    from: z.number(),
    kind: kindSchema,
    sessionId: z.string().optional(),
    to: z.number().optional(),
    worst: momentSchema,
});

const barSchema = z.object({ from: z.number(), slow: kindSchema.optional(), to: z.number(), used: z.number().optional() });

const pastSchema = z.object({
    bars: z.array(barSchema),
    isKept: z.boolean(),
    kind: z.literal("past"),
    period: z.enum(["hour", "day", "week"]),
    slow: z.array(slowSchema),
    totalMemoryKb: z.number().positive(),
});

export type UsageNow = z.infer<typeof nowSchema>;
export type UsagePast = z.infer<typeof pastSchema>;
export type UsageSession = z.infer<typeof sessionSchema>;
export type UsageProgram = z.infer<typeof programSchema>;
export type UsageBar = z.infer<typeof barSchema>;
export type SlowTime = z.infer<typeof slowSchema>;
export type SlowKind = z.infer<typeof kindSchema>;
export type Share = z.infer<typeof shareSchema>;
export type Period = UsagePast["period"];

const ask = async (view: Period | "now"): Promise<unknown> => {
    const read = getNative()?.hostLocal?.usage;

    if (read === undefined) {
        throw new Error("this app cannot tell what the coding agents use");
    }

    return await read(view);
};

/** Throws when the computer cannot be read, so the page can say so. */
export const readUsageNow = async (): Promise<UsageNow> => nowSchema.parse(await ask("now"));

export const readUsagePast = async (period: Period): Promise<UsagePast> => pastSchema.parse(await ask(period));

const stopSchema = z.enum(["ended", "gone", "refused", "running"]);

/** `gone`: it had ended already. `running`: some of it did not end when it was asked, and may be forced. */
export type StopOutcome = z.infer<typeof stopSchema>;

/** Stops a session's agent, or what an ended session left running; without a session, what all ended ones left. */
export const stopDeviceUsage = async (request: { force: boolean; sessionId?: string }): Promise<StopOutcome> => {
    const stop = getNative()?.hostLocal?.usageStop;

    if (stop === undefined) {
        throw new Error("this app cannot stop what the coding agents run");
    }

    return stopSchema.parse(await stop(request));
};
