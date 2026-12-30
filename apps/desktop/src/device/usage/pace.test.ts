// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { PaceState } from "./pace";
import { paceOf } from "./pace";

const QUIET: PaceState = { hasAgents: true, isWatched: false, locked: false, lowPower: false, onBattery: false };
const SECOND = 1000;
const MINUTE = 60 * SECOND;

describe(paceOf, () => {
    it.each<[string, Partial<PaceState>, number | undefined, boolean]>([
        ["nothing while no agent runs and nobody looks", { hasAgents: false }, undefined, false],
        ["nothing for a warning without an agent", { hasAgents: false, warnedForMs: 0 }, undefined, false],
        ["every second heartbeat while an agent runs", {}, MINUTE, false],
        ["the same on battery", { onBattery: true }, MINUTE, false],
        ["every 10 seconds after a warning", { warnedForMs: 0 }, 10 * SECOND, true],
        ["as before once a warning has lasted 10 minutes", { warnedForMs: 10 * MINUTE }, MINUTE, false],
        ["every 2 seconds for a page that can be seen", { isWatched: true }, 2 * SECOND, true],
        ["the same without an agent", { hasAgents: false, isWatched: true }, 2 * SECOND, true],
        ["every 5 seconds for a page on battery", { isWatched: true, onBattery: true }, 5 * SECOND, true],
        ["as without a page while the screen is locked", { isWatched: true, locked: true }, MINUTE, false],
        ["every 5 minutes in low power mode", { lowPower: true }, 5 * MINUTE, false],
        ["the same in low power mode for a warning", { lowPower: true, warnedForMs: 0 }, 5 * MINUTE, false],
        ["every 10 seconds for a page in low power mode", { isWatched: true, lowPower: true, onBattery: true }, 10 * SECOND, true],
    ])("measures %s", (_case, state, everyMs, hasTimer) => {
        expect(paceOf({ ...QUIET, ...state })).toStrictEqual({ everyMs, hasTimer });
    });
});
