/**
 * The longest block of account guidance an `acp_send` carries is set in two places: the desktop's Rust core refuses a
 * context over it (`packages/device-core/src/acp_call.rs`), the backend sizes its input cap from it (`constants.ts`).
 * One change must not reach only one side.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MAX_ACP_SEND_INPUT_BYTES, MAX_DEVICE_INPUT_BYTES } from "../../devices/lib/constants";
import { HOST_CONTEXT_MAX_BYTES } from "./constants";

const CONSTANT = /pub const HOST_CONTEXT_MAX_BYTES: usize = (\d+) \* 1024;/u;
const rust = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/acp_call.rs"), "utf8");

describe("a host's context limit", () => {
    it("is the same number in the desktop core and the backend", () => {
        const match = CONSTANT.exec(rust);

        expect(Number(match?.[1]) * 1024).toBe(HOST_CONTEXT_MAX_BYTES);
    });

    it("is the room an acp_send gets on top of the base input cap", () => {
        expect(MAX_ACP_SEND_INPUT_BYTES - MAX_DEVICE_INPUT_BYTES).toBe(HOST_CONTEXT_MAX_BYTES);
    });
});
