import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MIN_COMMIT_PROTOCOL, MIN_CONTEXT_PROTOCOL, MIN_DEVICE_PROTOCOL } from "./constants";

const REPORTED = /pub const BACKEND_PROTOCOL_VERSION: u32 = (\d+);/;

describe("device protocol floor", () => {
    it("is at or below the protocol the desktop reports to the backend, so no current build is called outdated", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        expect(Number.isSafeInteger(reported)).toBe(true);
        expect(MIN_DEVICE_PROTOCOL).toBeLessThanOrEqual(reported);
    });
});

describe("context protocol floor", () => {
    it("is at or below the protocol the desktop reports, so a current build with the switch on is capable", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        expect(MIN_CONTEXT_PROTOCOL).toBeLessThanOrEqual(reported);
    });
});

describe("commit protocol floor", () => {
    it("is at or below the protocol the desktop reports, and above the one before it learned the call", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        expect(MIN_COMMIT_PROTOCOL).toBeLessThanOrEqual(reported);
        // A build that reports protocol 4 does not know `acp_commit`: it must not be handed one.
        expect(MIN_COMMIT_PROTOCOL).toBeGreaterThan(MIN_CONTEXT_PROTOCOL);
    });
});
