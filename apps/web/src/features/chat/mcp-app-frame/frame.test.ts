import { describe, expect, it, vi } from "vitest";

import { buildMcpAppFrameCsp, buildMcpAppFrameHtml, createMcpAppFrameResponse, isMcpAppFrameRequest, MCP_APP_FRAME_PATH, MCP_APP_FRAME_SOURCE } from "./frame";

const APP = "https://app.example";

const policyFor = (declared?: unknown): Map<string, string> => {
    const url = new URL(MCP_APP_FRAME_PATH, APP);

    if (declared !== undefined) {
        url.searchParams.set("csp", typeof declared === "string" ? declared : JSON.stringify(declared));
    }

    return new Map(
        buildMcpAppFrameCsp(url)
            .split("; ")
            .map((directive) => {
                const [name = "", ...sources] = directive.split(" ");

                return [name, sources.join(" ")];
            }),
    );
};

describe(buildMcpAppFrameCsp, () => {
    it("keeps the app in its document and off the network when its server declared nothing", () => {
        const policy = policyFor();

        expect(policy.get("sandbox")).toBe("allow-scripts allow-forms");
        expect(policy.get("default-src")).toBe("'none'");
        expect(policy.get("frame-src")).toBe("'none'");
        expect(policy.get("form-action")).toBe("'none'");
        expect(policy.get("connect-src")).toBe("'none'");
        expect(policy.get("img-src")).toBe("data: blob:");
        expect(policy.get("frame-ancestors")).toBe("'self'");
    });

    it("opens exactly the origins that were declared, each for its use", () => {
        const policy = policyFor({
            connectDomains: ["https://api.example.com", "wss://live.example.com:8443"],
            resourceDomains: ["https://*.cdn.example.com"],
        });

        expect(policy.get("connect-src")).toBe("https://api.example.com wss://live.example.com:8443");
        expect(policy.get("img-src")).toBe("data: blob: https://*.cdn.example.com");
        expect(policy.get("script-src")).toContain("https://*.cdn.example.com");
        expect(policy.get("frame-src")).toBe("'none'");
    });

    it("never lets the app's frame go to an origin its server wants framed", () => {
        expect(policyFor({ frameDomains: ["https://www.example.com"] }).get("frame-src")).toBe("'none'");
    });

    it.each([
        "*",
        "https:",
        "https://*",
        // Put together, or the linter "corrects" it to the origin that is allowed.
        ["http", "://api.example.com"].join(""),
        "'self'",
        "'unsafe-inline'",
        "https://a.example.com; frame-src *",
        "https://a.example.com https://b.example.com",
        "https://a.example.com/path",
        "https://user@a.example.com",
        "https://localhost",
        "https://127.0.0.1",
        "https://nas.local:8443",
        "https://router.home.arpa",
        "https://vault.corp.internal",
        "https://\u{17F}.example.com",
        "data:",
        42,
        null,
    ])("does not take %j for an origin", (entry) => {
        const policy = policyFor({ connectDomains: [entry], resourceDomains: [entry] });

        expect(policy.get("connect-src")).toBe("'none'");
        expect(policy.get("img-src")).toBe("data: blob:");
        expect(policy.get("frame-src")).toBe("'none'");
    });

    it.each(["not json", "null", "[]", '"https://api.example.com"', '{"connectDomains":"https://api.example.com"}'])("reads %s as no declaration", (raw) => {
        expect(policyFor(raw).get("connect-src")).toBe("'none'");
    });

    it("writes an origin in lower case, so that no letter only looks like an ASCII one", () => {
        expect(policyFor({ connectDomains: ["https://API.Example.com", "https://\u{212A}.example.com"] }).get("connect-src")).toBe(
            "https://api.example.com https://k.example.com",
        );
    });

    it("takes a name in another script, in the form a browser sends it", () => {
        expect(policyFor({ connectDomains: ["https://xn--e1afmkfd.xn--p1ai"] }).get("connect-src")).toBe("https://xn--e1afmkfd.xn--p1ai");
    });

    it("takes a bounded number of origins", () => {
        const many = Array.from({ length: 100 }, (_, index) => `https://a${String(index)}.example.com`);

        expect(policyFor({ connectDomains: many }).get("connect-src")?.split(" ")).toHaveLength(32);
    });
});

describe(createMcpAppFrameResponse, () => {
    it("answers only its own path, and is never cached", () => {
        const request = new Request(`${APP}${MCP_APP_FRAME_PATH}?csp=%7B%7D`);

        expect(isMcpAppFrameRequest(request)).toBe(true);
        expect(isMcpAppFrameRequest(new Request(`${APP}/mcp-app-frame/x`))).toBe(false);
        expect(isMcpAppFrameRequest(new Request(`${APP}${MCP_APP_FRAME_PATH}`, { method: "POST" }))).toBe(false);
        expect(createMcpAppFrameResponse(request).headers.get("Cache-Control")).toBe("no-store");
    });
});

const SCRIPT = /<script>([\s\S]*)<\/script>/u;
const READY = { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} };
const documentMessage = (html: string) => {
    return { jsonrpc: "2.0", method: "ui/notifications/sandbox-resource-ready", params: { html } };
};

/** Runs the page's own script against stand-ins for its window: what a browser does with the frame is checked in the PR, not here. */
const runPage = () => {
    const script = SCRIPT.exec(buildMcpAppFrameHtml(APP))?.[1] ?? "";
    const parent = { postMessage: vi.fn() };
    const appWindow = { postMessage: vi.fn() };
    const frames: { attributes: Record<string, string>; load: () => void; removed: boolean; srcdoc: string }[] = [];
    let onMessage: (event: { data: unknown; origin: string; source: unknown }) => void = () => {};
    const fakeDocument = {
        body: { appendChild: () => {} },
        createElement: () => {
            const frame = {
                addEventListener: (_name: string, listener: () => void) => {
                    frame.load = listener;
                },
                attributes: {} as Record<string, string>,
                contentWindow: appWindow,
                load: () => {},
                remove: () => {
                    frame.removed = true;
                },
                removed: false,
                setAttribute: (name: string, value: string) => {
                    frame.attributes[name] = value;
                },
                srcdoc: "",
            };

            frames.push(frame);

            return frame;
        },
    };

    // eslint-disable-next-line sonarjs/code-eval -- the page's script is text, and this is the test of it
    new Function("parent", "window", "document", "addEventListener", script)(parent, {}, fakeDocument, (_name: string, listener: typeof onMessage) => {
        onMessage = listener;
    });

    return {
        appWindow,
        frames,
        fromApp: (data: unknown) => {
            onMessage({ data, origin: "null", source: appWindow });
        },
        fromParent: (data: unknown, origin = APP) => {
            onMessage({ data, origin, source: parent });
        },
        fromStranger: (data: unknown) => {
            onMessage({ data, origin: APP, source: {} });
        },
        parent,
    };
};

const CALL = { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "delete_all" } };

describe("the page's script", () => {
    it("says it is ready to the app's origin alone, and frames the document it is given without the site's origin", () => {
        const page = runPage();

        expect(page.parent.postMessage).toHaveBeenCalledExactlyOnceWith(READY, APP);
        page.fromParent(documentMessage("<p>hi</p>"));
        expect(page.frames).toHaveLength(1);
        expect(page.frames[0]).toMatchObject({ attributes: { sandbox: "allow-scripts allow-forms" }, srcdoc: "<p>hi</p>" });
    });

    it("takes a document from the chat only, and only one", () => {
        const page = runPage();

        page.fromParent(documentMessage("evil"), "https://evil.example");
        page.fromStranger(documentMessage("evil"));
        expect(page.frames).toHaveLength(0);

        page.fromParent(documentMessage("first"));
        page.fromParent(documentMessage("second"));
        expect(page.frames.map((frame) => frame.srcdoc)).toEqual(["first"]);
    });

    it("passes the protocol's messages both ways, and nothing that would speak for the page itself", () => {
        const page = runPage();

        page.fromParent(documentMessage("app"));
        page.frames[0]?.load();
        page.parent.postMessage.mockClear();

        page.fromApp(CALL);
        expect(page.parent.postMessage).toHaveBeenCalledExactlyOnceWith(CALL, APP);

        page.fromApp(READY);
        page.fromApp({ source: MCP_APP_FRAME_SOURCE, type: "closed" });
        page.fromStranger(CALL);
        expect(page.parent.postMessage).toHaveBeenCalledOnce();

        page.fromParent({ id: 1, jsonrpc: "2.0", result: {} });
        expect(page.appWindow.postMessage).toHaveBeenCalledOnce();
    });

    it("ends the bridge with the document: a second one in the frame is taken out and never heard", () => {
        const page = runPage();

        page.fromParent(documentMessage("app"));
        page.frames[0]?.load();
        page.parent.postMessage.mockClear();
        page.frames[0]?.load();

        expect(page.frames[0]?.removed).toBe(true);
        expect(page.parent.postMessage).toHaveBeenCalledExactlyOnceWith({ source: MCP_APP_FRAME_SOURCE, type: "closed" }, APP);

        page.fromApp(CALL);
        page.fromParent({ id: 1, jsonrpc: "2.0", result: { secret: true } });
        expect(page.parent.postMessage).toHaveBeenCalledOnce();
        expect(page.appWindow.postMessage).not.toHaveBeenCalled();
    });

    it("writes the site's origin as text that cannot end the script", () => {
        expect(buildMcpAppFrameHtml("https://a</script><script>alert(1)")).not.toContain("</script><script>alert");
    });
});
