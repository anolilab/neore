import { describe, expect, it } from "vitest";

import { confirmationEpochs, failureText, GuidanceFailures } from "./guidance-switch";

const settings = (pairingEpoch: number) => ({ hosts: [{ deviceId: "srv-1", guidanceEpoch: 0 }], pairingEpoch }) as Parameters<typeof confirmationEpochs>[0];

describe("guidance failures", () => {
    it("keeps each switch's failure until that switch is tried again", () => {
        const failures = new GuidanceFailures();

        failures.set("computer", "the computer's save failed");
        failures.set("srv-1", "the server's save failed");
        expect(failures.message("computer")).toBe("the computer's save failed");
        expect(failures.message("srv-1")).toBe("the server's save failed");

        failures.clear("srv-1");
        expect(failures.message("computer")).toBe("the computer's save failed");
        expect(failures.message("srv-1")).toBeUndefined();
    });

    it("says the switch may be wrong only when the settings could not be read either", () => {
        expect(failureText("save failed", false)).toBe("save failed");
        expect(failureText("save failed", true)).toContain("may not show what is saved");
    });
});

describe("the epochs a guidance confirmation is given under", () => {
    it("has none before the settings are read, and for a server that is not in them", () => {
        expect(confirmationEpochs(null)).toBeUndefined();
        expect(confirmationEpochs(null, "srv-1")).toBeUndefined();
        expect(confirmationEpochs(settings(3), "srv-other")).toBeUndefined();
    });

    it("counts zero as an epoch", () => {
        expect(confirmationEpochs(settings(0))).toEqual({ pairing: 0 });
        expect(confirmationEpochs(settings(0), "srv-1")).toEqual({ pairing: 0, server: 0 });
        expect(confirmationEpochs(settings(4), "srv-1")).toEqual({ pairing: 4, server: 0 });
    });
});
