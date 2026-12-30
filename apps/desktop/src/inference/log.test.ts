import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RequestEntry } from "./log";
import { RequestLog, statsOf } from "./log";

const entry = (overrides: Partial<RequestEntry> = {}): RequestEntry => {
    return { at: 1, durationMs: 1000, serverId: "a", source: "chat", waitedMs: 0, ...overrides };
};

describe(statsOf, () => {
    it("sums what the server says, leaves out what it does not, and does not blame it for a cancelled request", () => {
        expect(
            statsOf([
                entry({ cachedTokens: 50, completionTokens: 90, promptTokens: 100, ttftMs: 100 }),
                entry({ completionTokens: 10, promptTokens: 100, ttftMs: 900 }),
                entry({ at: 5, cause: "context-overflow", status: 400 }),
                entry({ at: 9, cause: "cancelled" }),
            ]),
        ).toStrictEqual({
            cacheRate: 0.5,
            failed: 1,
            lastFailure: { at: 5, cause: "context-overflow", status: 400 },
            requests: 3,
            tokens: 300,
            tokensPerSecond: 100,
            ttftMs: 900,
        });
        expect(statsOf([])).toStrictEqual({ failed: 0, requests: 0, tokens: 0 });
    });

    it("leaves a prompt with more cached than it holds out of the cache rate", () => {
        const wrong = entry({ cachedTokens: 9000, promptTokens: 1000 });

        expect(statsOf([wrong, entry({ cachedTokens: 9000, promptTokens: 10_000 })]).cacheRate).toBeCloseTo(0.9);
        expect(statsOf([wrong])).not.toHaveProperty("cacheRate");
    });
});

describe(RequestLog, () => {
    let folder: string;

    beforeEach(() => {
        folder = mkdtempSync(path.join(tmpdir(), "neore-log-"));
    });

    afterEach(() => {
        rmSync(folder, { force: true, recursive: true });
    });

    it("counts a request a fallback took for the fallback, survives a restart, and forgets a removed server", () => {
        const file = path.join(folder, "log.json");
        const log = new RequestLog(file);

        log.add(entry());
        log.add(entry({ fallbackId: "b" }));
        log.flush();

        const again = new RequestLog(file);

        expect([again.statsOf("a").requests, again.statsOf("b").requests]).toStrictEqual([1, 1]);
        again.forget("b");
        again.flush();
        expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(1);
    });

    it("starts empty from a damaged file", () => {
        const file = path.join(folder, "log.json");

        writeFileSync(file, "{");
        expect(new RequestLog(file).statsOf("a").requests).toBe(0);
    });
});
