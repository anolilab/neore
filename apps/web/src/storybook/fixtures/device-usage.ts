import { api } from "@neore/backend/api";

import type { Period, SlowTime, StopOutcome, UsageBar, UsageNow, UsagePast, UsageProgram, UsageSession } from "@neore/client-runtime/device-usage";
import { ago, DAY, HOUR, MINUTE } from "@/storybook/clock";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora } from "@/storybook/lunora";

const GIB = 1024 * 1024;

const program = (pid: number, ppid: number, name: string, cpu: number, gib: number, ranFor: number): UsageProgram => {
    return { cpu, memoryKb: gib * GIB, name, pid, ppid, readRate: cpu * 9_000_000, startedAt: ago(ranFor), writeRate: cpu * 2_000_000 };
};

const session = (id: string, programs: UsageProgram[], more: Partial<UsageSession> = {}): UsageSession => {
    return {
        cpu: programs.reduce((sum, { cpu }) => sum + cpu, 0),
        id,
        isBusy: false,
        isLeft: false,
        memoryKb: programs.reduce((sum, { memoryKb }) => sum + memoryKb, 0),
        programs,
        ...more,
    };
};

const TESTS = session(
    "s-tests",
    [
        program(410, 1, "claude", 0.03, 0.6, 48 * MINUTE),
        ...Array.from({ length: 8 }, (_, index) => program(420 + index, 410, "node", 0.026, 0.42, 12 * MINUTE)),
        program(430, 410, "chrome-headless-shell", 0.05, 1, 12 * MINUTE),
    ],
    { agentName: "Claude Code", isBusy: true },
);
const QUEUES = session("s-queues", [program(510, 1, "codex", 0.02, 0.7, 6 * MINUTE), program(511, 510, "cargo", 0.09, 1.7, 2 * MINUTE)], {
    agentName: "Codex",
    isBusy: true,
});
const NOTES = session("s-notes", [program(610, 1, "claude", 0, 0.6, 2 * HOUR)], { agentName: "Claude Code" });
const LEFT = session("s-landing", [program(710, 1, "node", 0.03, 1.2, 5 * HOUR)], { isLeft: true });
const LEFT_BROWSER = session("s-search", [program(810, 1, "chrome-headless-shell", 0, 0.5, 21 * HOUR)], { isLeft: true });
const APP_PROGRAMS = [program(10, 1, "Neore", 0.02, 0.5, 6 * HOUR), program(11, 10, "Neore Helper (Renderer)", 0.02, 1.2, 6 * HOUR)];

const nowOf = (sessions: UsageSession[], usedGib: number, more: Partial<UsageNow> = {}): UsageNow => {
    return {
        app: { cpu: 0.04, memoryKb: 1.7 * GIB, programs: APP_PROGRAMS },
        at: ago(0),
        computer: { cpu: 0.62, memoryKb: usedGib * GIB, totalMemoryKb: 32 * GIB },
        kind: "now",
        sessions,
        short: [],
        ...more,
    };
};

export const MEMORY_FULL = nowOf([TESTS, QUEUES, NOTES, LEFT, LEFT_BROWSER], 30.4, { short: ["memory"] });
export const ALL_FINE = nowOf([QUEUES, NOTES], 14.2);
/** The chats idle while another app keeps the processor busy. */
export const OTHERS_BUSY = nowOf([NOTES], 14.2, { computer: { cpu: 0.97, memoryKb: 14.2 * GIB, totalMemoryKb: 32 * GIB }, short: ["cpu"] });
export const NOTHING_RUNS = nowOf([], 9.1);

const slowTime = (kind: SlowTime["kind"], startedAgo: number, lasted: number, sessions: UsageSession[], more: Partial<SlowTime> = {}): SlowTime => {
    const from = ago(startedAgo);

    return {
        areOthersMore: true,
        from,
        kind,
        sessionId: sessions[0]?.id,
        to: from + lasted,
        worst: {
            app: { cpu: 0.05, memoryKb: 1.6 * GIB },
            cpu: kind === "cpu" ? 0.97 : 0.64,
            from,
            memoryKb: (kind === "memory" ? 31.6 : 20.7) * GIB,
            programs: (sessions[0]?.programs ?? []).slice(0, 3).map(({ cpu, memoryKb, name }) => {
                return { cpu, memoryKb, name, sessionId: sessions[0]?.id };
            }),
            sessions: sessions.map(({ cpu, id, isLeft, memoryKb }) => {
                return { cpu, id, isLeft, memoryKb };
            }),
            to: from + MINUTE,
        },
        ...more,
    };
};

const SLOW = [
    slowTime("memory", 4 * DAY, 9 * MINUTE, [LEFT]),
    slowTime("cpu", 3 * HOUR, 15 * MINUTE, [QUEUES, LEFT]),
    slowTime("memory", 90 * MINUTE, 26 * MINUTE, [TESTS, QUEUES, LEFT]),
];

const STEPS: Record<Period, { count: number; step: number }> = {
    day: { count: 9, step: 30 * MINUTE },
    hour: { count: 20, step: 3 * MINUTE },
    week: { count: 7, step: DAY },
};

const barsOf = (period: Period, slow: ReadonlyArray<SlowTime>): UsageBar[] => {
    const { count, step } = STEPS[period];

    return Array.from({ length: count }, (_, index): UsageBar => {
        // Days begin at midnight, twelve hours before the stories' clock; today lasts until now.
        const from = period === "week" ? ago((count - 1 - index) * DAY + 12 * HOUR) : ago((count - index) * step);
        const to = Math.min(from + step, ago(0));
        const found = slow.find((time) => time.from < to && (time.to ?? Infinity) > from);

        // One step of each period was not measured, a day without a slow time.
        return index === 2
            ? { from, to }
            : { from, ...(found !== undefined && { slow: found.kind }), to, used: found === undefined ? 0.3 + (index % 5) * 0.08 : 0.96 };
    });
};

const pastOf = (period: Period, more: Partial<UsagePast> = {}): UsagePast => {
    const { count, step } = STEPS[period];
    const slow = (more.slow ?? SLOW).filter(({ to }) => (to ?? Infinity) > ago(count * step));

    return { bars: barsOf(period, slow), isKept: true, kind: "past", period, totalMemoryKb: 32 * GIB, ...more, slow };
};

const pastWithSlowTimes = async (period: Period): Promise<UsagePast> => pastOf(period);
export const pastWithoutSlowTimes = async (period: Period): Promise<UsagePast> => pastOf(period, { slow: [] });
export const pastSwitchedOff = async (period: Period): Promise<UsagePast> => pastOf(period, { bars: [], isKept: false, slow: [] });

/** Nothing measured yet: the bars are there, and empty. */
export const pastEmpty = async (period: Period): Promise<UsagePast> => {
    const past = pastOf(period, { slow: [] });

    return {
        ...past,
        bars: past.bars.map(({ from, to }) => {
            return { from, to };
        }),
    };
};

/** Without the session that was stopped. */
export const withoutSession = (now: UsageNow, sessionId: string): UsageNow => {
    return { ...now, sessions: now.sessions.filter(({ id }) => id !== sessionId) };
};

/** A `beforeEach` that makes the page run in the desktop app, whose shell answers what the coding agents use and what became of a Stop. */
export const withDeviceUsage =
    (
        now: () => Promise<UsageNow>,
        past: (period: Period) => Promise<UsagePast> = pastWithSlowTimes,
        stop: (request: { force: boolean; sessionId?: string }) => Promise<StopOutcome> = async () => "ended",
    ) =>
    () => {
        const page = globalThis as { neoreNative?: unknown };

        // The three calls every shell has: without them the page takes the bridge for something else (`getNative`).
        page.neoreNative = {
            capabilities: ["device", "usage"],
            device: { execute: async () => {}, status: async () => ({ accountLabel: "ada", deviceId: "device_laptop", platform: "macos" }) },
            hostLocal: { usage: async (view: Period | "now") => (view === "now" ? await now() : await past(view)), usageStop: stop },
            notify: async () => {},
            onCompose: () => () => {},
            takePendingCompose: async () => false,
        };

        return () => {
            delete page.neoreNative;
        };
    };

/** A `beforeEach` that makes the page run in a browser again. */
export const inABrowser = () => {
    delete (globalThis as { neoreNative?: unknown }).neoreNative;
};

const TITLES: Record<string, { agentLabel: string; isLocked?: true; title?: string }> = {
    "s-landing": { agentLabel: "Claude Code", title: "Landing page tweaks" },
    "s-notes": { agentLabel: "Claude Code", isLocked: true },
    "s-queues": { agentLabel: "Codex", title: "Move billing to queues" },
    "s-search": { agentLabel: "Codex", title: "Search page tests" },
    "s-tests": { agentLabel: "Claude Code", title: "Fix flaky checkout test" },
};

/** The computers of the person: the one the desktop app runs on, and with `others` one elsewhere, one that is off and a server. */
export const computerFixtures = (others = false): LunoraFixture[] => [
    lunora(api.devices.functions.listDevices, () => {
        const device = (id: string, name: string, lastSeenAt: number, more: object = {}) => {
            return { _id: id, createdAt: ago(30 * 24 * HOUR), lastSeenAt, name, platform: "macos", toolNames: [], updateRequired: false, ...more };
        };

        return [
            device("device_laptop", "Ada's MacBook Pro", ago(0)),
            ...(others
                ? [
                      device("device_studio", "Studio desktop", ago(10_000)),
                      device("device_attic", "Attic", ago(72 * HOUR)),
                      device("device_build", "build-box", ago(0), { transport: "ssh", viaDeviceId: "device_laptop" }),
                  ]
                : []),
        ] as never;
    }),
];

/** What a computer elsewhere answers over the backend: `null` for one that never does. */
export const remoteUsageFixtures = (now: UsageNow | null, past: (period: Period) => Promise<UsagePast> = pastWithSlowTimes): LunoraFixture[] => [
    lunora(api.devices.usage.askUsage, ({ view }) => {
        return { callId: view };
    }),
    lunora(api.devices.usage.getUsageAnswer, async ({ callId }) => {
        if (now === null) {
            return { problem: "unreachable" as const };
        }

        return { answer: JSON.stringify(callId === "now" ? now : await past(callId as Period)) };
    }),
    lunora(api.devices.usage.dropUsageAnswer, null),
];

export const usageChatFixtures = (titles: typeof TITLES = TITLES): LunoraFixture[] => [
    lunora(
        api.devices.usage_chats.listUsageChats,
        ({ sessionIds }) =>
            sessionIds.flatMap((sessionId) =>
                titles[sessionId] === undefined ? [] : [{ ...titles[sessionId], sessionId, threadId: `thread_${sessionId}` }],
            ) as never,
    ),
];
