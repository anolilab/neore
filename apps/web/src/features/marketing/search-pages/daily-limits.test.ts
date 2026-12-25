import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DAILY_LIMITS } from "./daily-limits";

const limits = readFileSync(join(import.meta.dirname, "../../../../../../backend/lunora/lib/rate-limiter.ts"), "utf8");

const inBackend = (key: string): number => Number(new RegExp(String.raw`"${key}": Ratelimit\.fixedWindow\((\d+), DAY\)`, "u").exec(limits)?.[1]);

describe("the limits on the pricing page", () => {
    it.each([
        ["images", "chat/dailyImage"],
        ["messages", "chat/dailyText"],
        ["music", "chat/dailyMusic"],
        ["taskRuns", "tasks/dailyRuns"],
        ["video", "chat/dailyVideo"],
    ] as const)("are the ones the backend sets for %s", (kind, key) => {
        expect(DAILY_LIMITS[kind]).toEqual({ free: inBackend(`${key}:free`), paid: inBackend(`${key}:premium`) });
    });
});
