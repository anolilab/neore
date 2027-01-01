// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { remoteDocument, stopDocument } from "./remote";
import type { UsageNow, UsagePast } from "./view";

const COMMON = path.join(import.meta.dirname, "../../../../../packages/device-core/tests/common/usage_answers.json");
/** What the core signs and a page reads (`acp_usage.rs`, `client-runtime/device-usage.test.ts`). */
const answers = JSON.parse(readFileSync(COMMON, "utf8")) as { now: UsageNow; past: UsagePast; stop: { outcome: "ended" } };
const MAX_BYTES = 64 * 1024;

const program = (pid: number, name = "node"): UsageNow["app"]["programs"][number] => {
    return { cpu: 0.123456, memoryKb: pid + 0.5, name, pid, ppid: 1, readRate: 10.7, startedAt: 1_800_000_000_000, writeRate: 0 };
};

describe(remoteDocument, () => {
    it("writes what the core signs", () => {
        expect(JSON.parse(remoteDocument(answers.now))).toStrictEqual(answers.now);
        expect(JSON.parse(remoteDocument(answers.past))).toStrictEqual(answers.past);
        expect(JSON.parse(stopDocument("ended"))).toStrictEqual(answers.stop);
    });

    it("rounds the figures, and leaves nothing in a name that looks like a path", () => {
        const view = { ...answers.now, app: { ...answers.now.app, programs: [program(1000, "/opt/tools/run\nme")] } };

        expect((JSON.parse(remoteDocument(view)) as UsageNow).app.programs).toStrictEqual([
            { ...program(1000), cpu: 0.1235, memoryKb: 1001, name: "_opt_tools_run_me", readRate: 11 },
        ]);
    });

    it("names the heaviest programs alone when all are too many, and keeps every session with its sums", () => {
        const sessions = Array.from({ length: 12 }, (_, index) => {
            return {
                cpu: 0.01,
                id: `s-${String(index)}`,
                isBusy: false,
                isLeft: false,
                memoryKb: 5000,
                programs: Array.from({ length: 200 }, (_each, pid) => program(pid)),
            };
        });
        const text = remoteDocument({ ...answers.now, sessions });
        const view = JSON.parse(text) as UsageNow;

        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_BYTES);
        expect(view.sessions).toHaveLength(12);
        expect(view.sessions.every(({ memoryKb, programs }) => memoryKb === 5000 && programs[0]?.pid === 199 && programs.length >= 20)).toBe(true);
    });

    it("keeps the latest slow times when a week holds too many", () => {
        const [slow] = answers.past.slow as [UsagePast["slow"][number]];
        const text = remoteDocument({
            ...answers.past,
            slow: Array.from({ length: 1000 }, (_, index) => {
                return { ...slow, from: index };
            }),
        });
        const kept = (JSON.parse(text) as UsagePast).slow;

        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_BYTES);
        expect(kept.length).toBeGreaterThan(50);
        expect(kept.at(-1)?.from).toBe(999);
    });
});
