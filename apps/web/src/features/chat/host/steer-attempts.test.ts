import { describe, expect, it } from "vitest";

import { clearComposerDrafts } from "../split/composer-drafts";
import { beginSteer, forgetOtherSteerAttempts, heldSteerPrefix, mergeReturnedSteers, returnSteer, settleSteerRequest, steerRequestId } from "./steer-attempts";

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

    it("forgets the id of other words as new words begin", () => {
        const first = steerRequestId("t9", "go left");

        steerRequestId("t9", "go right");

        expect(steerRequestId("t9", "go left")).not.toBe(first);
    });
});

describe("words given back to the box", () => {
    it("keep the order they were sent in, also when they come back one at a time, and go ahead of what was typed since", () => {
        const first = beginSteer("t5", "go left");
        const second = beginSteer("t5", "go right");

        returnSteer("t5", second);
        expect(mergeReturnedSteers("t5", "and test")?.text).toBe("go right\n\nand test");

        returnSteer("t5", first);
        expect(mergeReturnedSteers("t5", "go right\n\nand test")?.text).toBe("go left\n\ngo right\n\nand test");
        expect(mergeReturnedSteers("t5", "anything")).toBeUndefined();
    });

    it("go in front of a box that no longer starts with the words that came back before", () => {
        const first = beginSteer("t6", "one");
        const second = beginSteer("t6", "two");

        returnSteer("t6", second);
        mergeReturnedSteers("t6", "");
        returnSteer("t6", first);

        expect(mergeReturnedSteers("t6", "something else")?.text).toBe("one\n\nsomething else");
    });
});

describe("words an earlier try left an id for, held beside a draft", () => {
    it("are found as the box's first paragraph, kept while the box holds them, and forgotten when it does not", () => {
        steerRequestId("t8", "go left");

        expect(heldSteerPrefix("t8", "go left")).toBeUndefined();
        expect(heldSteerPrefix("t8", "go left\n\nmore")).toBe("go left");
        expect(heldSteerPrefix("t8", "go left more")).toBeUndefined();

        forgetOtherSteerAttempts("t8", "go left\n\nmore");
        expect(heldSteerPrefix("t8", "go left\n\nmore")).toBe("go left");

        forgetOtherSteerAttempts("t8", "go right\n\nmore");
        expect(heldSteerPrefix("t8", "go left\n\nmore")).toBeUndefined();
    });
});
