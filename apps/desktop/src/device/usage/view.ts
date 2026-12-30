/**
 * What the Diagnostics page is told: the figures of now, or a period of the past. Plain data with session ids and no titles; the page asks
 * the backend whose chat a session is. The page's half is `apps/web/src/lib/native/device-usage.ts`.
 */
import type { Share, SlowKind, SlowTime, UsageSpan } from "./history";
import { causeOf } from "./history";
import type { ProcessUsage } from "./spent";
import { identity } from "./spent";
import type { Compared } from "./watcher";

interface ProgramView extends Share {
    name: string;
    pid: number;
    ppid: number;
    /** Bytes a second, where the system tells. */
    readRate?: number;
    startedAt: number;
    writeRate?: number;
}

interface SessionView extends Share {
    /** Absent for a leftover. */
    agentName?: string;
    id: string;
    isBusy: boolean;
    isLeft: boolean;
    programs: ProgramView[];
}

export interface UsageNow {
    app: Share & { programs: ProgramView[] };
    at: number;
    computer: Share & { totalMemoryKb: number };
    kind: "now";
    sessions: SessionView[];
    /** What runs short: the warnings that are raised. */
    short: SlowKind[];
}

export const PERIODS = ["hour", "day", "week"] as const;

export type Period = (typeof PERIODS)[number];

export interface UsageBar {
    from: number;
    /** What was slow in it. */
    slow?: SlowKind;
    to: number;
    /** The processor or the memory, whichever was higher, from 0 to 1; absent for a time that was not measured. */
    used?: number;
}

export interface UsagePast {
    bars: UsageBar[];
    /** False while the switch is off: nothing is kept. */
    isKept: boolean;
    kind: "past";
    period: Period;
    slow: (Omit<SlowTime, "worst"> & { areOthersMore: boolean; sessionId?: string; worst: SlowTime["worst"] })[];
    totalMemoryKb: number;
}

export interface NowContext {
    /** The live sessions by id. */
    agents: ReadonlyMap<string, { agentName: string; busy: boolean }>;
    /** When the computer started, in epoch milliseconds. */
    boot: number;
    cores: number;
    platform: NodeJS.Platform;
    short: SlowKind[];
    totalMemoryKb: number;
}

/** Linux tells the start of a process in hundredths of a second since the boot, the others in microseconds since 1970. */
const startedAt = (started: number, { boot, platform }: NowContext): number => Math.round(platform === "linux" ? boot + started * 10 : started / 1000);

export const nowView = ({ before, reading, span }: Compared, context: NowContext): UsageNow => {
    const seconds = (reading.at - before.at) / 1000;
    const programs = (rows: ProcessUsage[]): ProgramView[] =>
        rows
            .filter(({ hasEnded }) => !hasEnded)
            .map((row) => {
                const earlier = before.table.get(identity(row));
                const since = (total: number | undefined, from: number | undefined): number => Math.max(0, (total ?? 0) - (from ?? 0));
                const others = rows.filter(({ within }) => within === row.pid);
                // The root of a Linux scope has the figures of all in it: what is left without the others is its own.
                const cpu = others.reduce((sum, other) => sum - since(other.cpu, before.table.get(identity(other))?.cpu), since(row.cpu, earlier?.cpu));
                const memoryKb = others.reduce((sum, other) => sum - (other.memoryKb ?? 0), row.memoryKb ?? 0);
                // Of a program that was not there before, everything is new, but its reads of the first moment would look like a flood.
                const isKnown = earlier !== undefined && row.diskRead !== undefined && earlier.diskRead !== undefined;

                return {
                    cpu: Math.min(1, Math.max(0, cpu) / (seconds * context.cores)),
                    memoryKb: Math.max(0, memoryKb),
                    name: row.name,
                    pid: row.pid,
                    ppid: row.ppid,
                    ...(isKnown && {
                        readRate: since(row.diskRead, earlier.diskRead) / seconds,
                        writeRate: since(row.diskWritten, earlier.diskWritten) / seconds,
                    }),
                    startedAt: startedAt(row.started, context),
                };
            });
    const programsOf = (id: string): ProgramView[] => programs(reading.owned.sessions.get(id)?.rows ?? []);

    return {
        app: { ...span.app, programs: programs(reading.owned.app) },
        at: reading.at,
        computer: { cpu: span.cpu, memoryKb: span.memoryKb, totalMemoryKb: context.totalMemoryKb },
        kind: "now",
        sessions: span.sessions.map((session) => {
            const agent = session.isLeft ? undefined : context.agents.get(session.id);

            return { ...session, ...(agent !== undefined && { agentName: agent.agentName }), isBusy: agent?.busy === true, programs: programsOf(session.id) };
        }),
        short: context.short,
    };
};

const MINUTE = 60_000;
const HALF_HOUR = 30 * MINUTE;
const HOUR = 60 * MINUTE;
/** So that the first measurement of a morning is not one bar over the whole width. */
const SHORTEST_DAY_MS = 4 * HOUR;

/** The local midnight `daysAgo` days before `now`'s: a day with a change of the clock has 23 or 25 hours. */
const midnight = (now: number, daysAgo = 0): number => {
    const day = new Date(now);

    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - daysAgo);

    return day.getTime();
};

const steps = (from: number, to: number, step: number): { from: number; to: number }[] =>
    Array.from({ length: Math.ceil((to - from) / step) }, (_, index) => {
        return { from: from + index * step, to: from + (index + 1) * step };
    });

const framesOf = (period: Period, now: number, spans: ReadonlyArray<UsageSpan>): { from: number; to: number }[] => {
    if (period === "hour") {
        return steps(now - HOUR, now, 3 * MINUTE);
    }

    if (period === "week") {
        return Array.from({ length: 7 }, (_, index) => {
            return { from: midnight(now, 6 - index), to: index === 6 ? now : midnight(now, 5 - index) };
        });
    }

    const today = midnight(now);
    const first = spans.find(({ to }) => to > today)?.from ?? now;
    const from = Math.max(today, Math.min(first, now - SHORTEST_DAY_MS));

    return steps(today + Math.floor((from - today) / HALF_HOUR) * HALF_HOUR, now, HALF_HOUR);
};

export const pastView = (
    { slow, spans }: { slow: ReadonlyArray<SlowTime>; spans: ReadonlyArray<UsageSpan> },
    { isKept, now, period, totalMemoryKb }: { isKept: boolean; now: number; period: Period; totalMemoryKb: number },
): UsagePast => {
    const frames = framesOf(period, now, spans);
    const start = frames[0]?.from ?? now;
    const shown = slow.filter(({ to }) => to === undefined || to > start);

    return {
        bars: frames.map(({ from, to }) => {
            const inside = spans.filter((span) => span.to > from && span.from < to);
            const slowest = shown.find((time) => time.from < to && (time.to ?? now) > from);

            return {
                from,
                ...(slowest !== undefined && { slow: slowest.kind }),
                to,
                ...(inside.length > 0 && { used: Math.min(1, Math.max(...inside.map(({ cpu, memoryKb }) => Math.max(cpu, memoryKb / totalMemoryKb)))) }),
            };
        }),
        isKept,
        kind: "past",
        period,
        slow: shown.map((time) => {
            return { ...time, ...causeOf(time, totalMemoryKb) };
        }),
        totalMemoryKb,
    };
};
