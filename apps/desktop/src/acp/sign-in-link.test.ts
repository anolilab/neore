import { describe, expect, it } from "vitest";

import { signInMethods } from "./protocol";
import { capSignInMessage, parseSignInLink } from "./sign-in-link";

/** An address with the given scheme, written so a formatter does not turn an insecure one into a secure one. */
const withScheme = (scheme: string, rest: string): string => `${scheme}:${rest}`;

describe("a sign-in link", () => {
    it("keeps a plain https address and names its host", () => {
        expect(parseSignInLink("https://auth.example.com/device?state=abc#frag")).toStrictEqual({
            host: "auth.example.com",
            url: "https://auth.example.com/device?state=abc#frag",
        });
    });

    it.each([
        ["http", withScheme("http", "//auth.example.com/device")],
        ["a script", withScheme("javascript", "alert(1)")],
        ["a file", "file:///etc/passwd"],
        ["a custom scheme", "myapp://login"],
        ["a user name", "https://accounts.example.com@evil.example.net/"],
        ["a password", withScheme("https", ["//user", "x@auth.example.com/"].join(":"))],
        ["an address", "https://203.0.113.9/login"],
        ["an IPv6 address", "https://[::1]/login"],
        ["a name without a dot", "https://localhost/login"],
        ["a port", "https://auth.example.com:8443/login"],
        ["no address at all", "not a url"],
        ["nothing", ""],
        ["a very long address", `https://auth.example.com/${"a".repeat(3000)}`],
    ])("refuses %s", (_name, raw) => {
        expect(parseSignInLink(raw)).toBeUndefined();
    });

    it("shows a look-alike host in its ASCII form", () => {
        // The first letter is Cyrillic: the page shows `xn--…`, not a name that reads as `auth`.
        expect(parseSignInLink("https://аuth.example.com/")?.host.startsWith("xn--")).toBe(true);
    });
});

describe("the words beside a link", () => {
    it("keeps plain text, drops control characters and cuts at 300 bytes", () => {
        expect(capSignInMessage("Enter this code: ABCD-1234")).toBe("Enter this code: ABCD-1234");
        expect(capSignInMessage("a\u{1B}[31mb\u{0}c")).toBe("a [31mb c");
        const cut = capSignInMessage("é".repeat(400));

        expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(300);
        expect(cut).not.toContain("\u{FFFD}");
    });
});

describe("the methods an agent offers", () => {
    it("keeps the ones the agent runs itself and drops secrets, terminals, unknown kinds and duplicates", () => {
        expect(
            signInMethods([
                { id: "device", name: "Device code" },
                { id: "device", name: "Again" },
                { id: "a", name: "Agent typed", type: "agent" },
                { _meta: { "api-key": { provider: "x" } }, id: "k", name: "Key" },
                { _meta: { gateway: {} }, id: "g", name: "Gateway" },
                { args: ["login"], id: "t", name: "Terminal", type: "terminal" },
                { id: "e", name: "Env", type: "env_var" },
                { id: "", name: "No id" },
                { id: "n" },
                "nonsense",
                null,
            ]),
        ).toStrictEqual([{ id: "device", name: "Device code" }, { id: "a", name: "Agent typed" }]);
    });

    it("caps the list and the length of a name, and takes anything else for none", () => {
        const many = Array.from({ length: 30 }, (_, index) => {
            return { id: `m${String(index)}`, name: "x".repeat(200) };
        });
        const kept = signInMethods(many);

        expect(kept).toHaveLength(8);
        expect(kept[0]?.name).toHaveLength(80);
        expect(signInMethods(undefined)).toStrictEqual([]);
        expect(signInMethods({})).toStrictEqual([]);
    });
});
