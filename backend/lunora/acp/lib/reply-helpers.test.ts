import { describe, expect, it } from "vitest";

import { hostActivityOf, MAX_ACTIVITY_HELPERS } from "./activity";
import type { CheckCalls } from "./reply-check";
import { type HelperTally, hostHelpersOf, MAX_COUNTED_HELPERS, noteHelper, readHostHelpers, savedHelpersOf } from "./reply-helpers";

const callsOf = (statuses: Record<string, string>): CheckCalls =>
    new Map(Object.entries(statuses).map(([id, status], index) => [id, { first: index, last: index, status, title: "Task", toolKind: "think" }])) as CheckCalls;

const ended = (spawnId: string, status: "cancelled" | "completed" | "failed", durationMs?: number) => {
    return { kind: "child_end" as const, spawnId, status, ...(durationMs !== undefined && { durationMs }) };
};

const said = (spawnId: string) => {
    return { field: "text" as const, kind: "child_text" as const, spawnId, text: "words" };
};

describe("hostHelpersOf", () => {
    it("counts how each helper came out by the call that started it, with the times of the ones that finished", () => {
        const helpers: HelperTally = new Map();

        noteHelper(helpers, said("a"));
        noteHelper(helpers, ended("a", "completed", 58_000));
        // A second end changes nothing.
        noteHelper(helpers, ended("a", "failed", 1));
        noteHelper(helpers, said("b"));
        noteHelper(helpers, ended("b", "failed", 21_000));
        noteHelper(helpers, said("c"));
        noteHelper(helpers, ended("c", "cancelled", 5));

        expect(hostHelpersOf(helpers, callsOf({ a: "completed", b: "failed", c: "cancelled" }))).toStrictEqual({
            done: 1,
            failed: 1,
            stopped: 1,
            times: [
                { durationMs: 58_000, result: "done" },
                { durationMs: 21_000, result: "failed" },
            ],
            unfinished: 0,
        });
    });

    // At the end of a turn the computer closes the helpers it heard no end of, as `completed` when the turn finished: that is not their word.
    it("never calls a helper done or failed whose own call did not end", () => {
        const helpers: HelperTally = new Map();

        noteHelper(helpers, ended("background", "completed"));
        noteHelper(helpers, ended("broken", "failed"));
        noteHelper(helpers, said("open"));
        noteHelper(helpers, ended("stopped", "cancelled"));
        noteHelper(helpers, ended("unknown", "completed"));

        expect(hostHelpersOf(helpers, callsOf({ background: "in_progress", broken: "pending", open: "in_progress", stopped: "in_progress" }))).toMatchObject({
            done: 0,
            failed: 0,
            stopped: 1,
            times: [],
            unfinished: 4,
        });
    });

    it.each([
        ["left running in the background: its call returned, and no end of its own was told", [said("b")]],
        ["heard again after the end told for it", [said("b"), ended("b", "completed", 2000), { ...said("b"), text: "" }, ended("b", "completed", 9000)]],
    ])("counts nothing, and lists it with no state, where one helper was %s", (_name, events) => {
        const helpers: HelperTally = new Map();
        const all = [said("a"), ...events];

        for (const event of all) {
            noteHelper(helpers, event);
        }

        const calls = callsOf({ a: "in_progress", b: "completed" });

        expect(hostHelpersOf(helpers, calls)).toBeUndefined();
        expect(savedHelpersOf({ helperEvents: "whole", isWholeTurn: true, tallies: { calls, helpers } })).toStrictEqual({ untold: true });

        const call = (id: string, status: "completed" | "in_progress") => {
            return { event: { id, kind: "tool" as const, status, title: `Task ${id}`, toolKind: "think" } };
        };

        // How many run is not known either, so no number is given.
        expect(
            hostActivityOf([
                call("a", "in_progress"),
                call("b", "completed"),
                ...all.map((event) => {
                    return { event };
                }),
            ])?.helpers,
        ).toStrictEqual({
            rows: [
                { id: "a", status: "running", title: "Task a" },
                { id: "b", title: "Task b" },
            ],
            running: 0,
            total: 2,
        });
    });

    it("counts every helper, past what the live view or a reply's text would keep, and says nothing past its bound", () => {
        const many = (count: number): HelperTally => {
            const helpers: HelperTally = new Map();

            for (let index = 0; index < count; index += 1) {
                noteHelper(helpers, said(`h${String(index)}`));
            }

            return helpers;
        };

        expect(hostHelpersOf(many(17), callsOf({}))).toMatchObject({ unfinished: 17 });
        expect(hostHelpersOf(many(MAX_COUNTED_HELPERS), callsOf({}))).toMatchObject({ unfinished: MAX_COUNTED_HELPERS });
        expect(hostHelpersOf(many(MAX_COUNTED_HELPERS + 1), callsOf({}))).toBeUndefined();
        expect(hostHelpersOf(many(MAX_COUNTED_HELPERS + 50), callsOf({}))).toBeUndefined();
        expect(hostHelpersOf(new Map(), callsOf({}))).toBeUndefined();
    });
});

describe("the live list", () => {
    const heard = (count: number) =>
        hostActivityOf(
            Array.from({ length: count }, (_, index) => {
                return { event: said(`h${String(index)}`) };
            }),
        );

    it("lists nothing past the counted bound, rather than a total cut short", () => {
        expect(heard(MAX_COUNTED_HELPERS)?.helpers).toMatchObject({ running: MAX_COUNTED_HELPERS, total: MAX_COUNTED_HELPERS });
        expect(heard(MAX_COUNTED_HELPERS)?.helpers?.rows).toHaveLength(MAX_ACTIVITY_HELPERS);
        // Untold, with no number: an earlier turn's counts must not stand in for these.
        expect(heard(MAX_COUNTED_HELPERS + 1)?.helpers).toStrictEqual({ rows: [], running: 0, total: 0 });
    });
});

describe("savedHelpersOf", () => {
    const tallies = (...ids: string[]) => {
        const helpers: HelperTally = new Map();

        for (const id of ids) {
            noteHelper(helpers, said(id));
        }

        return { calls: callsOf({}), helpers };
    };
    const whole = { helperEvents: "whole" as const, isWholeTurn: true };
    const untold = { untold: true };

    it("counts only a whole turn, read whole, that its computer vouched for", () => {
        expect(savedHelpersOf({ ...whole, tallies: tallies("a") })).toMatchObject({ unfinished: 1 });
        expect(savedHelpersOf({ ...whole, isWholeTurn: false, tallies: tallies("a") })).toStrictEqual(untold);
        expect(savedHelpersOf({ ...whole, helperEvents: undefined, tallies: tallies("a") })).toStrictEqual(untold);
        expect(savedHelpersOf({ ...whole, helperEvents: "lost", tallies: tallies("a") })).toStrictEqual(untold);
        expect(savedHelpersOf({ ...whole, tallies: tallies(...Array.from({ length: MAX_COUNTED_HELPERS + 1 }, (_, index) => String(index))) })).toStrictEqual(
            untold,
        );
    });

    it("marks a turn it cannot tell of: not read whole, or every word of its helpers lost", () => {
        expect(savedHelpersOf({ ...whole, tallies: undefined })).toStrictEqual(untold);
        expect(savedHelpersOf({ ...whole, helperEvents: "lost", tallies: tallies() })).toStrictEqual(untold);
    });

    it("says nothing where no helper ran, so an earlier turn's counts may be shown", () => {
        expect(savedHelpersOf({ ...whole, tallies: tallies() })).toBeUndefined();
        expect(savedHelpersOf({ ...whole, helperEvents: undefined, isWholeTurn: false, tallies: tallies() })).toBeUndefined();
    });
});

describe("readHostHelpers", () => {
    const stored = { done: 1, failed: 0, stopped: 0, times: [{ durationMs: 10, result: "done" }], unfinished: 0 };
    const read = (hostHelpers: unknown) => readHostHelpers({ neore: { hostHelpers } });

    it("rebuilds the counts, so nothing stored beside them leaves with them", () => {
        expect(read({ ...stored, names: ["secret"], times: [{ durationMs: 10, name: "secret", result: "done" }] })).toStrictEqual(stored);
    });

    it("rebuilds the mark of a turn that is not told", () => {
        expect(read({ names: ["secret"], untold: true })).toStrictEqual({ untold: true });
    });

    it.each([
        ["nothing stored", undefined],
        ["no times list", { ...stored, times: undefined }],
        ["a count that is no count", { ...stored, done: -1 }],
        ["a missing count", { ...stored, stopped: undefined }],
        ["no helper at all", { ...stored, done: 0, times: [] }],
        ["a time of a helper that did not finish", { ...stored, times: [{ durationMs: 10, result: "stopped" }] }],
        ["more times than helpers", { ...stored, times: [stored.times[0], stored.times[0]] }],
        ["a time that is no length", { ...stored, times: [{ durationMs: 1.5, result: "done" }] }],
        ["more helpers than are counted", { ...stored, unfinished: MAX_COUNTED_HELPERS }],
    ])("reads nothing from %s", (_name, value) => {
        expect(read(value)).toBeUndefined();
    });
});
