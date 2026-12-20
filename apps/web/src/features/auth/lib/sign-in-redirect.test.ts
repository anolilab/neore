import { describe, expect, it } from "vitest";

import { resolveSignInRedirect, returnToHeader } from "./sign-in-redirect";

describe(resolveSignInRedirect, () => {
    it("prefers the form's own, then the URL's, then a provider's own choice, then the chat", () => {
        expect(resolveSignInRedirect("/a", "/b", "/c")).toBe("/a");
        expect(resolveSignInRedirect(undefined, "/b", "/c")).toBe("/b");
        expect(resolveSignInRedirect(undefined, undefined, "/c")).toBe("/c");
        expect(resolveSignInRedirect(undefined, undefined, "/")).toBe("/chat");
    });
});

describe(returnToHeader, () => {
    it("keeps a path with its query and anchor", () => {
        expect(returnToHeader("/chat/thread-7?model=x#message-1:2")).toEqual({ "x-return-to": "/chat/thread-7?model=x#message-1:2" });
    });

    it("percent-encodes what a header value cannot carry, without encoding twice", () => {
        expect(returnToHeader("/chat?q=café%20au")).toEqual({ "x-return-to": "/chat?q=caf%C3%A9%20au" });
    });

    it("leaves out a prompt link's text and an invitation token", () => {
        expect(returnToHeader("/chat?prompt=my+secret&model=gpt")).toEqual({ "x-return-to": "/chat?model=gpt" });
        expect(returnToHeader("/auth/sign-up?invite=abc")).toEqual({ "x-return-to": "/auth/sign-up" });
    });

    it("sends no header for an address that does not parse, so the sign-in still goes ahead", () => {
        expect(returnToHeader("//")).toEqual({});
        expect(returnToHeader("https://")).toEqual({});
    });

    it("sends no header for a snapshot link or a page naming one, whose token must not reach a mailed link", () => {
        const token = "cd".repeat(32);

        expect(returnToHeader(`/snapshot/${token}`)).toEqual({});
        expect(returnToHeader(`/de/snapshot/${token}`)).toEqual({});
        expect(returnToHeader(`/auth/sign-in?redirectTo=${encodeURIComponent(`/snapshot/${token}`)}`)).toEqual({});
    });

    it("keeps only the path of an address on another origin", () => {
        expect(returnToHeader("https://evil.test/steal?x=1")).toEqual({ "x-return-to": "/steal?x=1" });
    });
});
