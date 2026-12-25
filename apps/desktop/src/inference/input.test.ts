import { describe, expect, it } from "vitest";

import { readInferenceRequest } from "./input";

const ID = "3f2b8c1e-1111-4222-8333-444455556666";

describe(readInferenceRequest, () => {
    it("reads each change, a removed key apart from one not named", () => {
        expect(readInferenceRequest({ action: "add", address: "192.168.1.2:1", key: " k ", name: "n" })).toStrictEqual({
            action: "add",
            server: { address: "192.168.1.2:1", key: "k", name: "n" },
        });
        expect(readInferenceRequest({ action: "update", id: ID, key: "" })).toStrictEqual({ action: "update", change: { key: "" }, id: ID });
        expect(readInferenceRequest({ action: "update", id: ID, name: "n" })).toStrictEqual({ action: "update", change: { name: "n" }, id: ID });
    });

    it.each([
        null,
        {},
        { action: "drop" },
        { action: "enable", enabled: "yes" },
        { action: "remove", id: "../x" },
        { action: "add", address: "" },
        { action: "add", address: "a".repeat(3000) },
        // A line break would end the header the key is sent in.
        { action: "add", address: "192.168.1.2:1", key: "k\r\nx-evil: 1" },
    ])("refuses %j", (message) => {
        expect(() => readInferenceRequest(message)).toThrow("inference:");
    });
});
