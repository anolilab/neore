import { describe, expect, it } from "vitest";

import { DESTINATIONS, parsedSearchOf, PATHS, TOKEN } from "@/lib/snapshot-link-test-kit";

import { authCallbackURL, outboundDestination, resolveSignInRedirect, returnToHeader } from "./sign-in-redirect";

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

describe(outboundDestination, () => {
    // Every spelling of the shared table that the router reads as a snapshot link, written as the destination a form holds.
    const snapshotDestinations = DESTINATIONS.filter((spelling) => spelling.snapshot && (spelling.key ?? "redirectTo") === "redirectTo").map(
        (spelling) => [spelling.name, parsedSearchOf(spelling, TOKEN).redirectTo as string] as const,
    );

    it.each(snapshotDestinations)("replaces a destination spelled as %s with /", (_name, destination) => {
        expect(outboundDestination(destination)).toBe("/");
    });

    it.each(PATHS.filter((spelling) => spelling.snapshot))("replaces the path of $name with /", (spelling) => {
        expect(outboundDestination(spelling.path(TOKEN))).toBe("/");
    });

    it("keeps an ordinary destination", () => {
        expect(outboundDestination("/chat")).toBe("/chat");
        expect(outboundDestination("/chat/thread-1?model=x#message-2")).toBe("/chat/thread-1?model=x#message-2");
        expect(outboundDestination("/snapshots-of-chat")).toBe("/snapshots-of-chat");
    });
});

describe(authCallbackURL, () => {
    const base = { basePath: "/auth", baseURL: "https://app.test", viewPaths: { CALLBACK: "callback" } };

    it("builds the address of the destination, or of the provider's callback page when the client persists", () => {
        expect(authCallbackURL({ ...base, redirectTo: "/chat" })).toBe("https://app.test/chat");
        expect(authCallbackURL({ ...base, persistClient: true, redirectTo: "/chat" })).toBe("https://app.test/auth/callback?redirectTo=%2Fchat");
    });

    it("sends / for a bearer destination, in the destination and in a callback the caller chose", () => {
        const bearer = `/snapshot/${TOKEN}`;

        expect(authCallbackURL({ ...base, redirectTo: bearer })).toBe("https://app.test/");
        expect(authCallbackURL({ ...base, persistClient: true, redirectTo: bearer })).toBe("https://app.test/auth/callback?redirectTo=%2F");
        expect(authCallbackURL({ ...base, callbackURL: bearer, redirectTo: "/chat" })).toBe("https://app.test/");
        expect(authCallbackURL({ ...base, callbackURL: "/chat/a", redirectTo: bearer })).toBe("https://app.test/chat/a");
    });
});
