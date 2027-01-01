// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { SlowKind, SlowTime, UsageSpan } from "./history";
import { causeOf, decodeUsage, encodeUsage, KEPT_FOR_MS, MAX_BYTES, UsageHistory } from "./history";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = 1_800_000_000_000;
const BOOT = START - DAY;
const GIB = 1024 * 1024;

const span = (from: number, to: number, more: Partial<UsageSpan> = {}): UsageSpan => {
    return { app: { cpu: 0.01, memoryKb: GIB }, cpu: 0.5, from: START + from, memoryKb: 8 * GIB, sessions: [], to: START + to, ...more };
};

const slowSpan = (from: number, to: number, more: Partial<UsageSpan> = {}): SlowTime["worst"] => {
    return { ...span(from, to, more), programs: [{ cpu: 0.4, memoryKb: GIB, name: "node", sessionId: "chat" }] };
};

/** What was short from one minute to another, with what was used then. */
const short = (kind: SlowKind, from: number, to: number, more?: Partial<UsageSpan>): Map<SlowKind, SlowTime["worst"]> =>
    new Map([[kind, slowSpan(from * MINUTE, to * MINUTE, more)]]);

describe(UsageHistory, () => {
    it("joins what is close into a minute: the processor on average, the most memory", () => {
        const history = new UsageHistory();
        const share = { cpu: 0.4, id: "chat", isLeft: false, memoryKb: GIB };

        history.add(span(0, 10_000, { cpu: 0.2, memoryKb: GIB }));
        history.add(span(10_000, 40_000, { cpu: 0.6, memoryKb: 3 * GIB, sessions: [share] }));

        expect(history.spans).toStrictEqual([span(0, 40_000, { cpu: 0.5, memoryKb: 3 * GIB, sessions: [{ ...share, cpu: 0.3 }] })].map((one) => expect.objectContaining({ ...one, app: expect.anything() as unknown })));

        // Another minute, and one after a time that was not measured.
        history.add(span(40_000, 100_000));
        history.add(span(200_000, 210_000));

        expect(history.spans.map(({ from, to }) => [from - START, to - START])).toStrictEqual([
            [0, 40_000],
            [40_000, 100_000],
            [200_000, 210_000],
        ]);
    });

    it("keeps minutes for a day, then five minutes, and nothing after seven days", () => {
        const history = new UsageHistory();

        for (let minute = 0; minute < 10; minute += 1) {
            history.add(span(minute * MINUTE, (minute + 1) * MINUTE));
        }

        history.tidy(START + DAY);
        expect(history.spans).toHaveLength(10);

        history.tidy(START + DAY + 11 * MINUTE);
        expect(history.spans).toHaveLength(2);

        history.tidy(START + KEPT_FOR_MS + 5 * MINUTE);
        expect(history.spans).toHaveLength(1);
    });

    it("lets the newer time win after the clock was set back", () => {
        const history = new UsageHistory();

        history.add(span(0, MINUTE));
        history.add(span(MINUTE, 2 * MINUTE));
        history.add(span(MINUTE / 2, 1.5 * MINUTE));

        expect(history.spans.map(({ from }) => from - START)).toStrictEqual([MINUTE / 2]);
    });

    it("makes one slow time of two that are less than two minutes apart, and remembers its worst moment", () => {
        const history = new UsageHistory();

        expect(history.mark(short("memory", 0, 1), START + MINUTE)).toBe(true);
        expect(history.mark(short("memory", 1, 2, { memoryKb: 15 * GIB }), START + 2 * MINUTE)).toBe(false);
        expect(history.mark(new Map(), START + 3 * MINUTE)).toBe(true);
        expect(history.mark(short("memory", 4, 4.5), START + 4.5 * MINUTE)).toBe(true);
        expect(history.mark(new Map(), START + 6 * MINUTE)).toBe(true);
        // Two minutes later is another one, and so is another kind.
        history.mark(short("memory", 8, 9), START + 9 * MINUTE);
        history.mark(new Map([...short("memory", 9, 10), ...short("cpu", 9, 10)]), START + 10 * MINUTE);

        expect(history.slow.map(({ from, kind, to, worst }) => [kind, from - START, to === undefined ? undefined : to - START, worst.memoryKb / GIB])).toStrictEqual([
            ["memory", 0, 6 * MINUTE, 15],
            ["memory", 8 * MINUTE, undefined, 8],
            ["cpu", 9 * MINUTE, undefined, 8],
        ]);
    });
});

describe(causeOf, () => {
    const share = (id: string, cpu: number, gib: number) => {
        return { cpu, id, isLeft: false, memoryKb: gib * GIB };
    };

    it.each<[string, SlowKind, Partial<UsageSpan>, ReturnType<typeof causeOf>]>([
        ["the session with the most of what ran short", "memory", { memoryKb: 15 * GIB, sessions: [share("a", 0.9, 2), share("b", 0.1, 8)] }, { areOthersMore: false, sessionId: "b" }],
        ["the other one for the processor", "cpu", { cpu: 1, sessions: [share("a", 0.9, 2), share("b", 0.1, 8)] }, { areOthersMore: false, sessionId: "a" }],
        ["other apps beside the session", "memory", { memoryKb: 15 * GIB, sessions: [share("a", 0, 4)] }, { areOthersMore: true, sessionId: "a" }],
        ["no session below a tenth of the computer", "cpu", { cpu: 1, sessions: [share("a", 0.09, 8)] }, { areOthersMore: true }],
        ["nobody when no session is there", "memory", { memoryKb: 15 * GIB }, { areOthersMore: true }],
    ])("names %s", (_case, kind, used, cause) => {
        expect(causeOf({ from: START, kind, worst: slowSpan(0, MINUTE, used) }, 16 * GIB)).toStrictEqual(cause);
    });
});

describe("the file of a week", () => {
    const seen = [{ pid: 5, sessionId: "chat", started: 7 }];
    const spans = [span(0, MINUTE, { sessions: [{ cpu: 0.25, id: "chat", isLeft: true, memoryKb: GIB }] })];
    const slow: SlowTime[] = [{ from: START, kind: "cpu", to: START + MINUTE, worst: slowSpan(0, MINUTE) }];

    it("comes back as it was", () => {
        expect(decodeUsage(encodeUsage({ seen, slow, spans }, BOOT), BOOT + 1000)).toStrictEqual({ seen, slow, spans });
    });

    it("ends a slow time that lasted when the app stopped with the last measurement, not with its worst moment", () => {
        const history = new UsageHistory();

        for (let minute = 0; minute < 10; minute += 1) {
            const [from, to] = [minute * MINUTE, (minute + 1) * MINUTE];

            history.add(span(from, to));
            history.mark(new Map([["cpu", slowSpan(from, to)]]), START + to);
        }

        const again = new UsageHistory(decodeUsage(encodeUsage({ seen, slow: history.slow, spans: history.spans }, BOOT), BOOT));

        expect(again.slow.map(({ from, to }) => [from, to])).toStrictEqual([[START, START + 10 * MINUTE]]);
    });

    it("forgets the processes, and only them, after another boot", () => {
        expect(decodeUsage(encodeUsage({ seen, slow, spans }, BOOT), BOOT + MINUTE)).toStrictEqual({ seen: [], slow, spans });
    });

    it("drops the oldest of both when it would be too large", () => {
        const history = new UsageHistory({ slow: Array.from({ length: 20 }, () => slow[0] as SlowTime), spans: Array.from({ length: 20 }, () => spans[0] as UsageSpan) });

        history.shorten();

        expect([history.slow.length, history.spans.length]).toStrictEqual([18, 18]);
    });

    it.each(["", "{", "{}", '{"version":2}', encodeUsage({ seen, slow, spans }, BOOT).replace('["chat"]', "[]")])("begins anew with %j", (text) => {
        expect(decodeUsage(text, BOOT)).toStrictEqual({ seen: [], slow: [], spans: [] });
    });

    it("holds a full week with ten chats in less than 2 MB", () => {
        const history = new UsageHistory();
        const sessions = Array.from({ length: 10 }, (_, index) => {
            return { cpu: 0.0123, id: `web-0190a1b2-c3d4-7e5f-8a9b-${String(index).padStart(12, "0")}`, isLeft: false, memoryKb: 1_234_567 };
        });

        for (let at = 0; at < KEPT_FOR_MS; at += MINUTE) {
            history.add(span(at, at + MINUTE, { sessions }));
        }

        history.tidy(START + KEPT_FOR_MS);

        // A day of minutes and six days of five minutes.
        expect(history.spans.length).toBeLessThan(1440 + 6 * 288 + 5);
        expect(encodeUsage({ seen, slow, spans: history.spans }, BOOT).length).toBeLessThan(MAX_BYTES);
    });
});
