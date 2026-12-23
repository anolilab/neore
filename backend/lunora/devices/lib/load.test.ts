import { describe, expect, it } from "vitest";

import { readLoadWarnings } from "./load";

describe("readLoadWarnings", () => {
    it("reads as no warning when the device secret cannot be decrypted, so the heartbeat still lands", async () => {
        const now = Date.now();
        const payload = JSON.stringify({ deviceId: "d1", issuedAt: now, kind: "load", lowDisk: true, v: 1 });
        const secret = async (): Promise<string> => {
            throw new Error("cannot decrypt");
        };

        await expect(readLoadWarnings({ payload, signature: "x" }, { deviceId: "d1", now, secret, windowMs: 60_000 })).resolves.toBeUndefined();
    });
});
