/**
 * What the coding agents of a computer use, now or in the past week, and a Stop of what is no longer needed: the shapes and the rules that the web app and
 * the phone share, and how another device asks a computer (`backend/lunora/devices/usage.ts`). The desktop app asks its own shell instead
 * (`apps/web/src/lib/native/device-usage.ts`).
 */
import * as z from "zod";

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

/** The figures of now, as a computer tells them (`apps/desktop/src/device/usage/view.ts`). */
export const usageNowSchema = z.object({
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

export const usagePastSchema = z.object({
    bars: z.array(barSchema),
    isKept: z.boolean(),
    kind: z.literal("past"),
    period: z.enum(["hour", "day", "week"]),
    slow: z.array(slowSchema),
    totalMemoryKb: z.number().positive(),
});

export type UsageNow = z.infer<typeof usageNowSchema>;
export type UsagePast = z.infer<typeof usagePastSchema>;
export type UsageSession = z.infer<typeof sessionSchema>;
export type UsageProgram = z.infer<typeof programSchema>;
export type UsageBar = z.infer<typeof barSchema>;
export type SlowTime = z.infer<typeof slowSchema>;
export type SlowKind = z.infer<typeof kindSchema>;
export type Share = z.infer<typeof shareSchema>;
export type Period = UsagePast["period"];

export const stopOutcomeSchema = z.enum(["ended", "gone", "refused", "running"]);

const stopSchema = z.object({ kind: z.literal("stop"), outcome: stopOutcomeSchema });

/** `gone`: it had ended already. `running`: some of it did not end when it was asked, and may be forced. */
export type StopOutcome = z.infer<typeof stopOutcomeSchema>;

/** A session's agent, or what an ended session left running; without a session, what all ended ones left. */
export interface StopRequest {
    force: boolean;
    sessionId?: string;
}

/** One computer a page shows. */
export interface UsageReader {
    /** Throws when the computer cannot be read, so the page can say so. */
    readNow: () => Promise<UsageNow>;
    readPast: (period: Period) => Promise<UsagePast>;
    stop: (request: StopRequest) => Promise<StopOutcome>;
}

/** The chats in the order they are listed in, by what they use the most of. */
export const chatsOf = (now: UsageNow, by: "cpu" | "memoryKb"): UsageNow["sessions"] =>
    now.sessions.filter(({ isLeft }) => !isLeft).toSorted((left, right) => right[by] - left[by] || right.memoryKb - left.memoryKb);

/** Below this share of the computer no chat is to blame, as for a slow time of the past (`apps/desktop/src/device/usage/history.ts`). */
const MIN_BLAME = 0.1;

/** Who has the most of what runs short now, and whether other apps have more of it than Neore. */
export const causeOfNow = (now: UsageNow, kind: SlowKind): { areOthersMore: boolean; chat?: UsageNow["sessions"][number] } => {
    const used = ({ cpu, memoryKb }: Share): number => (kind === "cpu" ? cpu : memoryKb / now.computer.totalMemoryKb);
    const [heaviest] = chatsOf(now, kind === "cpu" ? "cpu" : "memoryKb");
    const ours = [now.app, ...now.sessions].reduce((sum, share) => sum + used(share), 0);

    return { areOthersMore: used(now.computer) - ours > ours, ...(heaviest !== undefined && used(heaviest) >= MIN_BLAME && { chat: heaviest }) };
};

export interface ProgramGroup {
    count: number;
    cpu: number;
    memoryKb: number;
    name: string;
    /** When the first of them began. */
    startedAt: number;
}

/** Programs of one name as one row, the largest first: a test runner's ten workers say nothing one by one. */
export const groupPrograms = (programs: ReadonlyArray<UsageProgram>, by: "cpu" | "memoryKb"): ProgramGroup[] => {
    const groups = new Map<string, ProgramGroup>();

    for (const { cpu, memoryKb, name, startedAt } of programs) {
        const group = groups.get(name) ?? { count: 0, cpu: 0, memoryKb: 0, name, startedAt };

        groups.set(name, {
            count: group.count + 1,
            cpu: group.cpu + cpu,
            memoryKb: group.memoryKb + memoryKb,
            name,
            startedAt: Math.min(group.startedAt, startedAt),
        });
    }

    return Array.from(groups, ([, group]) => group).toSorted((left, right) => right[by] - left[by]);
};

/** Why a computer elsewhere gave no figures: it was not reached, would not answer, or said what this app cannot read. */
export type UsageFailure = "outdated" | "refused" | "unreachable";

export class UsageUnansweredError extends Error {
    public readonly failure: UsageFailure;

    public constructor(failure: UsageFailure) {
        super(`the computer gave no figures: ${failure}`);
        this.name = "UsageUnansweredError";
        this.failure = failure;
    }
}

/** The four calls to the backend, each of which goes out now or fails: a question held for later would wake a computer nobody looks at. */
export interface UsageCalls {
    answer: (callId: string) => Promise<{ answer?: string; problem?: "refused" | "unreachable" } | null>;
    ask: (view: Period | "now") => Promise<{ callId: string }>;
    drop: (callId: string) => Promise<unknown>;
    stop: (request: StopRequest) => Promise<{ callId: string }>;
}

const LOOK_EVERY_MS = 500;
/** The backend ends a call after 30 seconds (`USAGE_CALL_DEADLINE_MS`), and says so a moment later. */
const GIVE_UP_MS = 33_000;

const REFUSALS: Readonly<Record<string, UsageFailure>> = { DEVICE_OFFLINE: "unreachable", DEVICE_OUTDATED: "outdated" };

/** What the backend said when it did not ask the computer at all. Any other failure (no connection, too many at once) stays as it is. */
const refusalOf = (error: unknown): unknown => {
    const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
    const failure = typeof code === "string" ? REFUSALS[code] : undefined;

    return failure === undefined ? error : new UsageUnansweredError(failure);
};

const parsed = <T>(schema: z.ZodType<T>, text: string): T => {
    try {
        return schema.parse(JSON.parse(text));
    } catch {
        // Never the text or what is wrong with it: an error is reported, and this names programs.
        throw new UsageUnansweredError("refused");
    }
};

const PAUSE = async (ms: number): Promise<void> => {
    await new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
};

/**
 * Asks one of the person's own computers through the backend. The answer waits there for this one reader, who drops it once read; one that cannot be
 * dropped goes by itself within a minute.
 */
export const remoteUsage = (calls: UsageCalls, pause: (ms: number) => Promise<void> = PAUSE): UsageReader => {
    const answerTo = async <T>(call: Promise<{ callId: string }>, schema: z.ZodType<T>): Promise<T> => {
        let callId: string;

        try {
            ({ callId } = await call);
        } catch (error) {
            throw refusalOf(error);
        }

        for (let waited = 0; waited < GIVE_UP_MS; waited += LOOK_EVERY_MS) {
            await pause(LOOK_EVERY_MS);

            const found = await calls.answer(callId);

            if (found !== null) {
                calls.drop(callId).catch(() => {});

                if (found.answer === undefined) {
                    throw new UsageUnansweredError(found.problem ?? "refused");
                }

                return parsed(schema, found.answer);
            }
        }

        throw new UsageUnansweredError("unreachable");
    };

    return {
        readNow: async () => await answerTo(calls.ask("now"), usageNowSchema),
        readPast: async (period) => await answerTo(calls.ask(period), usagePastSchema),
        stop: async (request) => {
            const { outcome } = await answerTo(calls.stop(request), stopSchema);

            return outcome;
        },
    };
};
