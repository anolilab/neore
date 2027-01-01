/* eslint-disable import/no-namespace -- zod/consistent-import requires the namespace form, which this rule forbids */

/**
 * What the computer, the app and each session used, for the last seven days, and the times it was slow. Steps of a minute for a day,
 * then of five minutes. A time that was not measured has no step.
 *
 * It holds session ids and numbers. Names of programs stand only beside a slow time, of its three heaviest.
 */
import * as z from "zod";

import type { SeenProcess } from "./owners";

export interface Share {
    /** Of all processor cores together, from 0 to 1. */
    cpu: number;
    memoryKb: number;
}

export interface SessionShare extends Share {
    id: string;
    /** Used by what the session left behind. */
    isLeft: boolean;
}

export interface UsageSpan extends Share {
    app: Share;
    from: number;
    sessions: SessionShare[];
    to: number;
}

export interface ProgramShare extends Share {
    name: string;
    /** Absent for the app's own. */
    sessionId?: string;
}

export type SlowKind = "cpu" | "memory";

export interface SlowTime {
    from: number;
    kind: SlowKind;
    /** Absent while it lasts. */
    to?: number;
    /** The moment at which most was used of what ran short. */
    worst: UsageSpan & { programs: ProgramShare[] };
}

export interface StoredUsage {
    seen: SeenProcess[];
    slow: SlowTime[];
    spans: UsageSpan[];
}

const MINUTE = 60_000;

export const FINE_STEP_MS = MINUTE;
const COARSE_STEP_MS = 5 * MINUTE;
const FINE_FOR_MS = 24 * 60 * MINUTE;

export const KEPT_FOR_MS = 7 * FINE_FOR_MS;
/** Two slow times of a kind that are less than this apart are one. */
const JOINED_MS = 2 * MINUTE;

export const MAX_BYTES = 2 * 1024 * 1024;

const join = (left: UsageSpan, right: UsageSpan): UsageSpan => {
    const [before, after] = [left.to - left.from, right.to - right.from];
    /** The processor on average, and the most memory: a peak is what a person looks for. */
    const both = (one: Share, other: Share): Share => {
        return { cpu: (one.cpu * before + other.cpu * after) / (before + after), memoryKb: Math.max(one.memoryKb, other.memoryKb) };
    };
    const nothing = { cpu: 0, memoryKb: 0 };
    const isSame = (one: SessionShare) => (other: SessionShare) => one.id === other.id && one.isLeft === other.isLeft;

    return {
        ...both(left, right),
        app: both(left.app, right.app),
        from: left.from,
        sessions: [
            ...left.sessions.map((one) => {
                return { ...one, ...both(one, right.sessions.find(isSame(one)) ?? nothing) };
            }),
            ...right.sessions
                .filter((one) => !left.sessions.some(isSame(one)))
                .map((one) => {
                    return { ...one, ...both(nothing, one) };
                }),
        ],
        to: right.to,
    };
};

/** `spans` with `next` at its end, as part of the last one if both fit into `step`. */
const append = (spans: UsageSpan[], next: UsageSpan, step: number): void => {
    const last = spans.at(-1);

    if (last !== undefined && last.to === next.from && next.to - last.from <= step) {
        spans.pop();
        spans.push(join(last, next));
    } else {
        spans.push(next);
    }
};

const keepWorst = (time: SlowTime, moment: SlowTime["worst"]): void => {
    const used = ({ cpu, memoryKb }: Share): number => (time.kind === "cpu" ? cpu : memoryKb);

    if (used(moment) > used(time.worst)) {
        Object.assign(time, { worst: moment });
    }
};

export class UsageHistory {
    #slow: SlowTime[];

    #spans: UsageSpan[];

    public constructor(stored?: Pick<StoredUsage, "slow" | "spans">) {
        this.#spans = stored?.spans ?? [];
        // One that lasted when the app stopped: until the last measurement, and it is not known for how long after.
        const measuredUntil = this.#spans.at(-1)?.to ?? 0;

        this.#slow = (stored?.slow ?? []).map((time) => {
            return { ...time, to: time.to ?? Math.max(time.from, time.worst.to, measuredUntil) };
        });
    }

    public get spans(): ReadonlyArray<UsageSpan> {
        return this.#spans;
    }

    public get slow(): ReadonlyArray<SlowTime> {
        return this.#slow;
    }

    public add(span: UsageSpan): void {
        // After a clock was set back, what is already there of that time gives way: time runs one way here.
        this.#spans = this.#spans.at(-1) !== undefined && (this.#spans.at(-1)?.to ?? 0) > span.from ? this.#spans.filter(({ to }) => to <= span.from) : this.#spans;
        append(this.#spans, span, FINE_STEP_MS);
    }

    /** Says what runs short as `at` is measured, with what was used then. True when a slow time began or ended. */
    public mark(short: ReadonlyMap<SlowKind, SlowTime["worst"]>, at: number): boolean {
        let hasChanged = false;

        for (const kind of ["cpu", "memory"] as const) {
            const last = this.#slow.findLast((time) => time.kind === kind);
            const open = last !== undefined && last.to === undefined ? last : undefined;
            const worst = short.get(kind);

            if (worst === undefined) {
                if (open !== undefined) {
                    open.to = Math.max(open.from, at);
                    hasChanged = true;
                }
            } else if (open !== undefined) {
                keepWorst(open, worst);
            } else if (last?.to !== undefined && at >= last.to && worst.from - last.to < JOINED_MS) {
                delete last.to;
                keepWorst(last, worst);
                hasChanged = true;
            } else {
                this.#slow.push({ from: worst.from, kind, worst });
                hasChanged = true;
            }
        }

        return hasChanged;
    }

    /** Thins and drops what is old. */
    public tidy(now: number): void {
        const spans: UsageSpan[] = [];

        for (const span of this.#spans) {
            if (span.to > now - KEPT_FOR_MS && span.from <= now) {
                append(spans, span, span.to < now - FINE_FOR_MS ? COARSE_STEP_MS : FINE_STEP_MS);
            }
        }

        this.#spans = spans;
        this.#slow = this.#slow.filter(({ from, to }) => (to ?? now) > now - KEPT_FOR_MS && from <= now);
    }

    /** Drops the oldest tenth: the file would be too large. */
    public shorten(): void {
        this.#spans = this.#spans.slice(Math.ceil(this.#spans.length / 10));
        this.#slow = this.#slow.slice(Math.ceil(this.#slow.length / 10));
    }
}

/** Below this share of the computer nobody is to blame. */
const MIN_BLAME = 0.1;

export interface Cause {
    /** Other apps used more of it than Neore and its agents. */
    areOthersMore: boolean;
    /** The session that used the most of what ran short; absent when none used enough to matter. */
    sessionId?: string;
}

export const causeOf = ({ kind, worst }: SlowTime, totalMemoryKb: number): Cause => {
    const used = ({ cpu, memoryKb }: Share): number => (kind === "cpu" ? cpu : memoryKb / totalMemoryKb);
    const ours = [worst.app, ...worst.sessions].reduce((sum, share) => sum + used(share), 0);
    const most = worst.sessions.toSorted((left, right) => used(right) - used(left))[0];

    return { areOthersMore: used(worst) - ours > ours, ...(most !== undefined && used(most) >= MIN_BLAME && { sessionId: most.id }) };
};

// ─── The file ───────────────────────────────────────────────────────────

const VERSION = 1;

const numberSchema = z.number().min(0);
/** The place of a session in `ids`, 1 for what it left behind, its processor and its memory. Rows of numbers: a week has thousands. */
const shareSchema = z.tuple([numberSchema, z.union([z.literal(0), z.literal(1)]), numberSchema, numberSchema]);
/** From, to, the computer's processor and memory, the app's, the sessions. */
const spanSchema = z.tuple([numberSchema, numberSchema, numberSchema, numberSchema, numberSchema, numberSchema, z.array(shareSchema)]);
const programSchema = z.tuple([z.string(), numberSchema.nullable(), numberSchema, numberSchema]);
const slowSchema = z.object({
    from: numberSchema,
    kind: z.enum(["cpu", "memory"]),
    programs: z.array(programSchema),
    to: numberSchema.optional(),
    worst: spanSchema,
});
const seenSchema = z.tuple([numberSchema, numberSchema, numberSchema]);
const fileSchema = z.object({
    /** When the computer started, in epoch milliseconds. */
    boot: numberSchema,
    ids: z.array(z.string()),
    seen: z.array(seenSchema),
    slow: z.array(slowSchema),
    spans: z.array(spanSchema),
    version: z.literal(VERSION),
});

/** On Linux a process's start counts from the boot, so after another boot the same numbers are another process. */
const SAME_BOOT_MS = 5000;

export const encodeUsage = ({ seen, slow, spans }: { [Key in keyof StoredUsage]: ReadonlyArray<StoredUsage[Key][number]> }, boot: number): string => {
    const places = new Map<string, number>();
    const placeOf = (id: string): number => {
        const place = places.get(id) ?? places.size;

        places.set(id, place);

        return place;
    };
    const cpuOf = ({ cpu }: Share): number => Math.round(cpu * 10_000) / 10_000;
    const kbOf = ({ memoryKb }: Share): number => Math.round(memoryKb);
    const spanOf = (span: UsageSpan): z.input<typeof spanSchema> => [
        span.from,
        span.to,
        cpuOf(span),
        kbOf(span),
        cpuOf(span.app),
        kbOf(span.app),
        span.sessions.map((share) => [placeOf(share.id), share.isLeft ? 1 : 0, cpuOf(share), kbOf(share)]),
    ];
    const file: z.input<typeof fileSchema> = {
        boot,
        ids: [],
        seen: seen.map(({ pid, sessionId, started }) => [placeOf(sessionId), pid, started]),
        slow: slow.map(({ from, kind, to, worst }) => {
            return {
                from,
                kind,
                programs: worst.programs.map((share) => [
                    share.name,
                    share.sessionId === undefined ? null : placeOf(share.sessionId),
                    cpuOf(share),
                    kbOf(share),
                ]),
                ...(to !== undefined && { to }),
                worst: spanOf(worst),
            };
        }),
        spans: spans.map((span) => spanOf(span)),
        version: VERSION,
    };

    return JSON.stringify({ ...file, ids: Array.from(places, ([id]) => id) });
};

/** Nothing for a text that is not ours: these are figures, and a new week begins. */
export const decodeUsage = (text: string, boot: number): StoredUsage => {
    try {
        const file = fileSchema.parse(JSON.parse(text));
        const idAt = (place: number): string => {
            const id = file.ids[place];

            if (id === undefined) {
                throw new Error("a session has no id");
            }

            return id;
        };
        const spanFrom = ([from, to, cpu, memoryKb, appCpu, appMemoryKb, sessions]: z.output<typeof spanSchema>): UsageSpan => {
            return {
                app: { cpu: appCpu, memoryKb: appMemoryKb },
                cpu,
                from,
                memoryKb,
                sessions: sessions.map(([place, left, share, kb]) => {
                    return { cpu: share, id: idAt(place), isLeft: left === 1, memoryKb: kb };
                }),
                to,
            };
        };

        return {
            seen:
                Math.abs(file.boot - boot) > SAME_BOOT_MS
                    ? []
                    : file.seen.map(([place, pid, started]) => {
                          return { pid, sessionId: idAt(place), started };
                      }),
            slow: file.slow.map(({ from, kind, programs, to, worst }) => {
                return {
                    from,
                    kind,
                    ...(to !== undefined && { to }),
                    worst: {
                        ...spanFrom(worst),
                        programs: programs.map(([name, place, cpu, memoryKb]) => {
                            return { cpu, memoryKb, name, ...(place !== null && { sessionId: idAt(place) }) };
                        }),
                    },
                };
            }),
            spans: file.spans.map((span) => spanFrom(span)),
        };
    } catch {
        return { seen: [], slow: [], spans: [] };
    }
};
