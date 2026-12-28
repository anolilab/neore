import { describe, expect, it } from "vitest";

import { EMPTY_TRAVEL_MEMORY, parseTravelMemory, showsSameTime, travelAction, withDismissedZone } from "./travel-zone";

const NOW = Date.parse("2026-12-24T10:00:00Z");
const BERLIN = "Europe/Berlin";
const NEW_YORK = "America/New_York";
const LONDON = "Europe/London";

const action = (overrides: Partial<Parameters<typeof travelAction>[0]>) =>
    travelAction({ automatic: false, deviceZone: NEW_YORK, memory: EMPTY_TRAVEL_MEMORY, now: NOW, savedZone: BERLIN, ...overrides });

describe(showsSameTime, () => {
    it("treats two zones with one clock all year as the same, and tells apart ones that only agree today", () => {
        expect(showsSameTime(BERLIN, "Europe/Vienna", NOW)).toBe(true);
        expect(showsSameTime("Asia/Kolkata", "Asia/Calcutta", NOW)).toBe(true);
        // Both an hour ahead of UTC in winter; Lagos has no summer time.
        expect(showsSameTime(BERLIN, "Africa/Lagos", NOW)).toBe(false);
        expect(showsSameTime(BERLIN, "Mars/Base", NOW)).toBe(false);
    });
});

describe(travelAction, () => {
    it("offers a switch when the device is in another zone than the saved one", () => {
        expect(action({})).toBe("offer");
        expect(action({ deviceZone: BERLIN })).toBe("none");
        expect(action({ savedZone: undefined })).toBe("none");
    });

    it("does not offer a zone that was turned down, and still offers the next one", () => {
        const memory = withDismissedZone(EMPTY_TRAVEL_MEMORY, NEW_YORK);

        expect(action({ memory })).toBe("none");
        expect(action({ deviceZone: LONDON, memory })).toBe("offer");
    });

    it("updates by itself only when that is on and this device moved: one that stayed home asks", () => {
        expect(action({ automatic: true, memory: { dismissed: [], lastZone: BERLIN } })).toBe("update");
        expect(action({ automatic: false, memory: { dismissed: [], lastZone: BERLIN } })).toBe("offer");
        expect(action({ automatic: true, deviceZone: BERLIN, memory: { dismissed: [], lastZone: BERLIN }, savedZone: NEW_YORK })).toBe("offer");
        expect(action({ automatic: true })).toBe("offer");
        // Last seen in London on an earlier trip, home again, while the phone has the account in Berlin.
        expect(action({ automatic: true, memory: { dismissed: [], lastZone: LONDON } })).toBe("offer");
    });
});

describe(parseTravelMemory, () => {
    it("reads what was stored and falls back to empty for anything else", () => {
        const memory = withDismissedZone({ dismissed: [LONDON], lastZone: BERLIN }, NEW_YORK);

        expect(parseTravelMemory(JSON.stringify(memory))).toStrictEqual({ dismissed: [NEW_YORK, LONDON], lastZone: BERLIN });

        for (const bad of [null, "", "not json", "null", "{\"dismissed\":\"x\",\"lastZone\":3}"]) {
            expect(parseTravelMemory(bad)).toStrictEqual({ dismissed: [] });
        }
    });
});
