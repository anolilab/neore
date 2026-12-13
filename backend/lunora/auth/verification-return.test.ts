import { describe, expect, it } from "vitest";

import { parseReturnTo, withVerificationReturn } from "./verification-return";

const LINK = "https://api.test/api/auth/verify-email?token=abc.def&callbackURL=%2F";

describe(parseReturnTo, () => {
    it("takes a path on this origin, with its query and anchor", () => {
        expect(parseReturnTo("/chat")).toBe("/chat");
        expect(parseReturnTo("/chat/thread-7?model=x#message-1:2")).toBe("/chat/thread-7?model=x#message-1:2");
        // An encoded slash in the query or anchor is no path separator.
        expect(parseReturnTo("/chat?next=%2Fa#x%2Fy")).toBe("/chat?next=%2Fa#x%2Fy");
    });

    it.each([
        undefined,
        null,
        "",
        "chat",
        "//evil.test",
        String.raw`/\evil.test`,
        "https://evil.test/chat",
        "/chat\nx",
        "/chat%2F..%2Fadmin",
        "/chat%5Cx",
        `/${"a".repeat(2100)}`,
    ])("refuses %j", (value) => {
        expect(parseReturnTo(value)).toBeUndefined();
    });
});

describe(withVerificationReturn, () => {
    it("points the link at the destination, encoded, and keeps the token", () => {
        const link = new URL(withVerificationReturn(LINK, "/chat/thread-7?model=x#message-1"));

        expect(link.searchParams.get("callbackURL")).toBe("/chat/thread-7?model=x#message-1");
        expect(link.searchParams.get("token")).toBe("abc.def");
    });

    it("leaves a link whose destination was chosen at sign-up, and one with no usable header, as it is", () => {
        const chosen = "https://api.test/api/auth/verify-email?token=t&callbackURL=%2Fchat%2Fa";

        expect(withVerificationReturn(chosen, "/chat/b")).toBe(chosen);
        expect(withVerificationReturn(LINK, undefined)).toBe(LINK);
        expect(withVerificationReturn(LINK, "//evil.test")).toBe(LINK);
        expect(withVerificationReturn("not a url", "/chat")).toBe("not a url");
    });
});
