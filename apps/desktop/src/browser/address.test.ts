import { describe, expect, it } from "vitest";

import { addressToUrl, allowsFrameNavigation, allowsNavigation, allowsRequest, isLocalHost } from "./address";

const PUBLIC = "https://example.com/page";
const LOCAL = "http://localhost:3000/";

describe("the address field", () => {
    it.each([
        ["example.com/a?b=c", "https://example.com/a?b=c"],
        [" http://example.com ", "http://example.com/"],
        ["localhost:3000", "http://localhost:3000/"],
        ["192.168.1.4:8080/x", "http://192.168.1.4:8080/x"],
        ["[::1]:5173", "http://[::1]:5173/"],
        ["[2606:4700:4700::1111]", "https://[2606:4700:4700::1111]/"],
    ])("opens %s as %s", (typed, url) => {
        expect(addressToUrl(typed)?.href).toBe(url);
    });

    it.each([
        "",
        "how to cook rice",
        "word",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "neore://auth/callback",
        "data:text/html,x",
        "https://user:pw@example.com",
        "example.com@evil.example",
    ])("refuses %j, which is never sent anywhere", (typed) => {
        expect(addressToUrl(typed)).toBeUndefined();
    });
});

describe("what counts as this computer or its network", () => {
    it.each([
        "localhost",
        "a.localhost",
        "LOCALHOST.",
        "printer.local",
        "127.0.0.1",
        "0.0.0.0",
        "10.1.2.3",
        "172.31.0.1",
        "192.168.0.1",
        "169.254.169.254",
        "100.100.1.1",
        "[::1]",
        "[::]",
        "[fd00::1]",
        "[fe80::1]",
    ])("%s does", (host) => {
        expect(isLocalHost(host)).toBe(true);
    });

    it.each(["example.com", "8.8.8.8", "172.32.0.1", "100.128.0.1", "localhost.example.com", "[2606:4700::1]"])("%s does not", (host) => {
        expect(isLocalHost(host)).toBe(false);
    });

    it.each([
        "http://2130706433/",
        "http://0x7f.1/",
        "http://[::ffff:127.0.0.1]/",
        "http://[::ffff:c0a8:1]/",
        "http://[64:ff9b::7f00:1]/",
        "http://[::7f00:1]/",
        "http://[2002:7f00:1::]/",
        "http://239.1.1.1/",
        "http://255.255.255.255/",
    ])("sees through %s", (raw) => {
        expect(isLocalHost(new URL(raw).hostname)).toBe(true);
    });
});

describe("what a page may reach", () => {
    it("keeps a page from the internet out of this computer and its network", () => {
        expect(allowsRequest(PUBLIC, "http://127.0.0.1:9229/json")).toBe(false);
        expect(allowsRequest(PUBLIC, "ws://localhost:3000/")).toBe(false);
        expect(allowsFrameNavigation(PUBLIC, "http://192.168.1.1/")).toBe(false);
        // A blank popup has no address of its own; it must not be a way around the rule.
        expect(allowsRequest("about:blank", "http://127.0.0.1:9229/json")).toBe(false);
        expect(allowsRequest("", "http://127.0.0.1:9229/json")).toBe(false);
    });

    it.each(["nas", "router", "nas.lan", "host.docker.internal", "box.home.arpa", "gpu.tail1234.ts.net", "gpu.netbird.cloud"])(
        "keeps the internet out of %s, but opens no typed word",
        (host) => {
            expect(allowsRequest(PUBLIC, `http://${host}:3000/`)).toBe(false);
            expect(isLocalHost(host)).toBe(false);
        },
    );

    it("lets a page with an overlay name, which may be published to the internet, reach its own host alone", () => {
        const page = "https://evil.tail1234.ts.net/";

        expect(allowsRequest(page, "https://evil.tail1234.ts.net/app.js")).toBe(true);
        expect(allowsRequest(page, "http://127.0.0.1:8788/")).toBe(false);
        expect(allowsRequest(page, "https://gpu.tail1234.ts.net/")).toBe(false);
        expect(allowsRequest("http://nas/", "http://127.0.0.1:8788/")).toBe(false);
        expect(allowsRequest("http://nas.lan/", "http://printer.lan/")).toBe(true);
    });

    it("lets Chromium draw a PDF, and nothing else use its schemes", () => {
        const viewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";

        expect(allowsFrameNavigation(PUBLIC, `${viewer}/index.html`)).toBe(true);
        expect(allowsRequest(PUBLIC, `${viewer}/pdf_viewer.js`)).toBe(true);
        expect(allowsRequest(PUBLIC, "chrome://resources/js/util.js")).toBe(true);
        expect(allowsNavigation(PUBLIC, `${viewer}/index.html`, true)).toBe(false);
        expect(allowsFrameNavigation(PUBLIC, `${viewer}.evil.example/`)).toBe(false);
        expect(allowsFrameNavigation(PUBLIC, "chrome://settings/")).toBe(false);
        expect(allowsRequest(PUBLIC, "chrome-extension://abcdefghijklmnopabcdefghijklmnop/x.js")).toBe(false);
    });

    it("lets a local page use local services, and any page the web", () => {
        expect(allowsRequest(LOCAL, "http://127.0.0.1:8788/api")).toBe(true);
        expect(allowsRequest(PUBLIC, "wss://live.example.com/")).toBe(true);
        expect(allowsRequest(PUBLIC, "data:image/png;base64,AA==")).toBe(true);
    });

    it("lets a person's tab be sent to a local address, as a sign-in does, and an agent's not", () => {
        expect(allowsNavigation(PUBLIC, "http://localhost:4321/callback?code=x", true)).toBe(true);
        expect(allowsNavigation(PUBLIC, "http://localhost:4321/callback?code=x", false)).toBe(false);
        expect(allowsNavigation(LOCAL, "http://localhost:3000/next", false)).toBe(true);
        // A debugger or a database, whoever sends the agent there.
        expect(allowsNavigation(LOCAL, "http://localhost:9229/json", false)).toBe(false);
    });

    it.each(["file:///etc/passwd", "neore://auth/callback?code=x", "zoommtg://join", "data:text/html,x", "javascript:1", "not a url"])(
        "never sends a tab to %s",
        (raw) => {
            expect(allowsNavigation(PUBLIC, raw, true)).toBe(false);
            expect(allowsRequest(PUBLIC, "file:///etc/passwd")).toBe(false);
        },
    );
});
