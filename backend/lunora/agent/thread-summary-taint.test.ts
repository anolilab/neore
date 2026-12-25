/**
 * What a thread's summaries carry into a call: the union of their recorded sources, and a row with no usable record counts as
 * having read a page, never as clean.
 */
import { describe, expect, it } from "vitest";

import { TAINT_VERSION } from "../devices/lib/taint-version";
import { threadSummaryTaint } from "./thread-summary-taint";

type Row = { taintedBy?: unknown; taintVersion?: number };

/** The two reads `threadSummaryTaint` makes: the thread's summaries, then its relationship row (none here). */
const contextWith = (rows: Row[]) =>
    ({
        db: {
            query: (table: string) => {
                return {
                    withIndex: () => {
                        return { take: async () => (table === "threadContextSummaries" ? rows : []) };
                    },
                };
            },
        },
    }) as never;

describe("threadSummaryTaint", () => {
    it("unions what every summary recorded, and is empty for clean ones", async () => {
        expect(
            await threadSummaryTaint(contextWith([{ taintedBy: ["files"], taintVersion: TAINT_VERSION }, { taintedBy: ["web", "knowledge"] }]), "t" as never),
        ).toStrictEqual(["web", "knowledge", "files"]);
        expect(await threadSummaryTaint(contextWith([{ taintedBy: [], taintVersion: TAINT_VERSION }]), "t" as never)).toStrictEqual([]);
        expect(await threadSummaryTaint(contextWith([]), "t" as never)).toStrictEqual([]);
    });

    it("counts a summary with no usable record of what it folded as having read a page", async () => {
        expect(await threadSummaryTaint(contextWith([{}]), "t" as never)).toStrictEqual(["web"]);
        expect(await threadSummaryTaint(contextWith([{ taintedBy: null }]), "t" as never)).toStrictEqual(["web"]);
        expect(await threadSummaryTaint(contextWith([{ taintedBy: "files" }]), "t" as never)).toStrictEqual(["web"]);
    });
});
