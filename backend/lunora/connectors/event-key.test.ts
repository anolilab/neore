import { describe, expect, it } from "vitest";

import { normalizedEventKey } from "./event-key";

const BASE = { account: "conn-1", event: "received", id: "18f1", object: "message", provider: "gmail" };

describe("normalizedEventKey", () => {
    it("is `provider:account:object:id:event`, and the same item always gives the same key", () => {
        expect(normalizedEventKey(BASE)).toBe("gmail:conn-1:message:18f1:received");
        expect(normalizedEventKey({ ...BASE })).toBe(normalizedEventKey(BASE));
    });

    it("never gives two accounts the same key for the same message id", () => {
        expect(normalizedEventKey({ ...BASE, account: "conn-2" })).not.toBe(normalizedEventKey(BASE));
    });

    it("keeps a separator inside a part from making two different items spell one key", () => {
        const left = normalizedEventKey({ ...BASE, account: "a:b", id: "c" });
        const right = normalizedEventKey({ ...BASE, account: "a", id: "b:c" });

        expect(left).not.toBe(right);
    });

    it("tells apart what happened to the same object", () => {
        expect(normalizedEventKey({ ...BASE, event: "labelled" })).not.toBe(normalizedEventKey(BASE));
    });
});
