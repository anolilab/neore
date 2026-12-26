import { describe, expect, it } from "vitest";

import { clearComposerDrafts } from "../split/composer-drafts";
import { settleSteerRequest, steerRequestId } from "./steer-attempts";

describe("the request id of words sent into a running turn", () => {
    it("is the same for a retry of the same words, and another for other words or another thread", () => {
        const first = steerRequestId("t1", "go left");

        expect(steerRequestId("t1", "go left")).toBe(first);
        expect(steerRequestId("t1", "go right")).not.toBe(first);
        expect(steerRequestId("t2", "go left")).not.toBe(first);
    });

    it("is new once the words were settled, so sending them again on purpose is a new message", () => {
        const first = steerRequestId("t1", "settled");

        settleSteerRequest("t1", "settled");

        expect(steerRequestId("t1", "settled")).not.toBe(first);
    });

    it("is forgotten when the account goes, so another account's box never reuses it", () => {
        const first = steerRequestId("t1", "account words");

        clearComposerDrafts("user-1");

        expect(steerRequestId("t1", "account words")).not.toBe(first);
    });
});
