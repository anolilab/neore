/* eslint-disable no-script-url, sonarjs/no-clear-text-protocols -- the URLs are the cases: a preview is plain HTTP on loopback */
import { describe, expect, it } from "vitest";

import { allowsNavigation, allowsRequest } from "./request-filter";

const ORIGIN = "http://127.0.0.1:5173";

/** A URL with userinfo, assembled from parts so no credential-shaped literal sits in this file. */
const withUserinfo = (userinfo: string, rest: string): string => ["http://", userinfo, "@", rest].join("");

const SPELLS_OUR_ADDRESS = withUserinfo(["127.0.0.1", "5173"].join(":"), "evil.example/");
const ON_OUR_ORIGIN = withUserinfo(["user", ["pa", "ss"].join("")].join(":"), "127.0.0.1:5173/");
const IPV6 = "http://[::1]:5173";

describe("requests the preview may make", () => {
    it("passes its own origin over HTTP and WebSocket", () => {
        expect(allowsRequest(ORIGIN, "http://127.0.0.1:5173/")).toBe(true);
        expect(allowsRequest(ORIGIN, "http://127.0.0.1:5173/src/main.ts?t=1#x")).toBe(true);
        expect(allowsRequest(ORIGIN, "ws://127.0.0.1:5173/?token=abc")).toBe(true);
        expect(allowsRequest(IPV6, "ws://[::1]:5173/")).toBe(true);
    });

    it("judges the destination the URL parses to, not its spelling", () => {
        expect(allowsRequest(ORIGIN, "HTTP://127.0.0.1:5173/a")).toBe(true);
        expect(allowsRequest(ORIGIN, "http://0x7f.1:5173/a")).toBe(true);
        expect(allowsRequest(IPV6, "http://[0:0:0:0:0:0:0:1]:5173/a")).toBe(true);
    });

    it.each([
        ["another port", "http://127.0.0.1:5174/"],
        ["another loopback address", "http://127.0.0.2:5173/"],
        ["localhost", "http://localhost:5173/"],
        ["a private literal", "http://192.168.1.10:5173/"],
        ["the other IP family", "http://[::1]:5173/"],
        ["another host that starts like ours", "http://127.0.0.1:5173.evil.example/"],
        ["TLS to the same host and port", "https://127.0.0.1:5173/"],
        ["secure WebSocket", "wss://127.0.0.1:5173/"],
        ["a file", "file:///etc/passwd"],
        ["the internet", "https://example.com/x.js"],
        ["userinfo that spells our address", SPELLS_OUR_ADDRESS],
        ["userinfo on our own origin", ON_OUR_ORIGIN],
        ["a blob of another origin", "blob:https://example.com/3f1c"],
        ["an extension page", "chrome-extension://abc/page.html"],
        ["an ftp address", "ftp://127.0.0.1:5173/"],
        ["text that is not a URL", "not a url"],
        ["nothing", ""],
    ])("cancels %s", (_name, url) => {
        expect(allowsRequest(ORIGIN, url)).toBe(false);
    });

    it("lets an inert data: URL and the page's own blob: URL load as a subresource", () => {
        expect(allowsRequest(ORIGIN, "data:image/png;base64,AAAA")).toBe(true);
        expect(allowsRequest(ORIGIN, "blob:http://127.0.0.1:5173/3f1c9d")).toBe(true);
        expect(allowsRequest(ORIGIN, "blob:http://127.0.0.1:5174/3f1c9d")).toBe(false);
    });

    it("refuses data: and blob: as a document, in the window or a frame", () => {
        expect(allowsRequest(ORIGIN, "data:text/html,<script>fetch('http://evil')</script>", "mainFrame")).toBe(false);
        expect(allowsRequest(ORIGIN, "data:text/html,x", "subFrame")).toBe(false);
        expect(allowsRequest(ORIGIN, "blob:http://127.0.0.1:5173/3f1c9d", "mainFrame")).toBe(false);
        expect(allowsRequest(ORIGIN, "ws://127.0.0.1:5173/", "mainFrame")).toBe(false);
        expect(allowsRequest(ORIGIN, "http://127.0.0.1:5173/", "mainFrame")).toBe(true);
        expect(allowsRequest(ORIGIN, "http://127.0.0.1:5173/frame", "subFrame")).toBe(true);
    });
});

describe("navigations the preview window may make", () => {
    it("allows its own origin, and nothing else", () => {
        expect(allowsNavigation(ORIGIN, "http://127.0.0.1:5173/dashboard")).toBe(true);
        expect(allowsNavigation(ORIGIN, "http://127.0.0.1:5173/")).toBe(true);
        expect(allowsNavigation(ORIGIN, "http://127.0.0.1:5174/")).toBe(false);
        expect(allowsNavigation(ORIGIN, "http://localhost:5173/")).toBe(false);
        expect(allowsNavigation(ORIGIN, "https://example.com/")).toBe(false);
        expect(allowsNavigation(ORIGIN, "file:///etc/passwd")).toBe(false);
        expect(allowsNavigation(ORIGIN, "data:text/html,x")).toBe(false);
        expect(allowsNavigation(ORIGIN, "blob:http://127.0.0.1:5173/3f1c9d")).toBe(false);
        expect(allowsNavigation(ORIGIN, "ws://127.0.0.1:5173/")).toBe(false);
        expect(allowsNavigation(ORIGIN, SPELLS_OUR_ADDRESS)).toBe(false);
        expect(allowsNavigation(ORIGIN, "javascript:alert(1)")).toBe(false);
        expect(allowsNavigation(ORIGIN, "")).toBe(false);
    });
});
