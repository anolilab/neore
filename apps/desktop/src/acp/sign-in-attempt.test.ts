import { describe, expect, it } from "vitest";

import { REMOTE_LINK_WAIT_MS } from "./sign-in-attempt";

describe("the wait for a remote sign-in's link", () => {
    // The web tells the person "about 30 seconds" (`apps/web/src/features/devices/components/agent-sign-in.tsx`, `lib/agent-sign-in-text.ts`): change both together.
    it("is the 30 seconds the web tells the person", () => {
        expect(REMOTE_LINK_WAIT_MS).toBe(30_000);
    });
});
