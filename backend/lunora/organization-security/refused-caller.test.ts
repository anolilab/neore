import { describe, expect, it } from "vitest";

import { LUNORA_FUNCTIONS } from "../_generated/functions";
import { mayRefusedCallerRun, REFUSED_CALLER_FUNCTIONS, refusalOf } from "./refused-caller";

const OPEN = "organization_security_functions:getMySignInStanding";

describe("what a refused caller may run", () => {
    it("names procedures that exist", () => {
        expect([...REFUSED_CALLER_FUNCTIONS].filter((path) => !(path in LUNORA_FUNCTIONS))).toStrictEqual([]);
    });

    it("is one listed call, or a batch of only those", () => {
        expect(mayRefusedCallerRun({ functionPath: OPEN })).toBe(true);
        expect(mayRefusedCallerRun({ calls: [{ functionPath: OPEN }] })).toBe(true);
        expect(mayRefusedCallerRun({ calls: [{ functionPath: OPEN }, { functionPath: "agent_threads:listThreads" }] })).toBe(false);
        expect(mayRefusedCallerRun({ calls: [] })).toBe(false);
        // The runtime reads `calls` on a batch and `functionPath` on a single call: neither field may hide the other.
        expect(mayRefusedCallerRun({ calls: [{ functionPath: OPEN }], functionPath: "agent_threads:listThreads" })).toBe(false);
        expect(mayRefusedCallerRun({ fanOut: {}, functionPath: OPEN })).toBe(false);
        expect(mayRefusedCallerRun(null)).toBe(false);
    });

    it("answers a suspended or refused caller, and no one else", () => {
        expect(refusalOf({ status: "ok" })).toBeNull();
        expect(refusalOf({ status: "gone" })).toBeNull();
        expect(refusalOf({ reason: "Spam", status: "banned" })).toStrictEqual({ code: "FORBIDDEN", message: "Spam" });
        expect(refusalOf({ refusals: [{ organizationId: "o", organizationName: "Acme", reason: "two_factor" }], status: "refused" })).toMatchObject({
            code: "ORGANIZATION_ACCESS_REFUSED",
        });
    });
});
