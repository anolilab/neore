import { describe, expect, it, vi } from "vitest";

import { plainAddress, siteOf } from "./sites";

// eslint-disable-next-line no-restricted-syntax -- the addresses of the build, which are read from its environment on import
vi.mock("@/lib/env", () => {
    return { APP_URL: "https://app.chat.example", LLM_GATEWAY_URL: "https://gateway.example", LUNORA_URL: "https://backend.example" };
});

const refused = (address: string): boolean => "refused" in siteOf(address);

describe("the sites an agent may be sent to", () => {
    it("are https sites of the internet, named by their exact host", () => {
        expect(siteOf("https://Mail.Example.com/inbox?q=1")).toMatchObject({ host: "mail.example.com" });

        for (const address of [
            ["http:", "//example.com/"].join(""),
            "https://user@example.com/",
            "https://bank.example@evil.example/",
            "https://example.com:8443/",
            "https://127.0.0.1/",
            "https://[::1]/",
            "https://localhost/",
            "https://nas.local/",
            "https://intranet/",
            "https://example.com./",
            "chrome://settings",
            // eslint-disable-next-line no-script-url -- one of the addresses that must be refused
            "javascript:alert(1)",
            "file:///etc/passwd",
            "not an address",
        ]) {
            expect(refused(address), address).toBe(true);
        }
    });

    it("are never Neore, a sign-in page, a password manager or an extension store, with any subdomain", () => {
        for (const host of [
            "app.chat.example",
            "x.app.chat.example",
            "backend.example",
            "gateway.example",
            "neore.ai",
            "accounts.google.com",
            ["ada", "onelogin", "com"].join("."),
            "vault.bitwarden.com",
            "my.1password.com",
            "chromewebstore.google.com",
            "account.live.com",
            "mysignins.microsoft.com",
            "eu-central-1.signin.aws.amazon.com",
            "vault.zoho.eu",
            "www.icloud.com",
            ["ada", "oktapreview", "com"].join("."),
        ]) {
            expect(refused(`https://${host}/`), host).toBe(true);
        }

        // Only whole names count.
        expect(refused("https://notonelogin.com/")).toBe(false);
        expect(refused("https://mail.google.com/")).toBe(false);
        expect(refused("https://outlook.live.com/")).toBe(false);
    });

    it("are told to the agent without the values an address carries", () => {
        expect(plainAddress(new URL("https://example.com/a?token=abc&page=2#part"))).toBe("https://example.com/a (with token, page)");
    });
});
