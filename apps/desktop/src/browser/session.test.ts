import { describe, expect, it, vi } from "vitest";

import { isProfileId, partitionOf } from "./profile";
import { browserUserAgent, profileSession } from "./session";
import { parseSettings } from "./settings";

type Filter = (details: Record<string, unknown>, callback: (answer: { cancel: boolean }) => void) => void;

const fake = vi.hoisted(() => {
    return { sessions: new Map<string, Record<string, unknown>>() };
});

vi.mock("electron", () => {
    const fromPartition = (name: string) => {
        const existing = fake.sessions.get(name);

        if (existing !== undefined) {
            return existing;
        }

        const ses: Record<string, unknown> = {
            getUserAgent: () => "Mozilla/5.0 Chrome/150.0 Electron/45.8.2 Safari/537.36",
            on: (event: string, listener: unknown) => {
                ses[event] = listener;
            },
            setDevicePermissionHandler: (handler: unknown) => {
                ses.device = handler;
            },
            setDisplayMediaRequestHandler: vi.fn(),
            setPermissionCheckHandler: (handler: unknown) => {
                ses.check = handler;
            },
            setPermissionRequestHandler: (handler: unknown) => {
                ses.request = handler;
            },
            setSpellCheckerEnabled: vi.fn(),
            setUserAgent: vi.fn(),
            webRequest: {
                onBeforeRequest: (filter: unknown) => {
                    ses.filter = filter;
                },
                onBeforeSendHeaders: (filter: unknown) => {
                    ses.headers = filter;
                },
            },
        };

        fake.sessions.set(name, ses);

        return ses;
    };

    return { session: { fromPartition } };
});

type Handler = (...args: unknown[]) => unknown;

const contentsAt = (url: string) => {
    return { getURL: () => url, isDestroyed: () => false };
};

const cancelled = (details: Record<string, unknown>): boolean => {
    let result: boolean | undefined;

    (fake.sessions.get("persist:neore-browser-person")?.filter as Filter)(details, ({ cancel }) => {
        result = cancel;
    });

    return result === true;
};

describe("a profile's session", () => {
    it("is a partition of its own, for a known kind of profile only", () => {
        expect(partitionOf("agent-abc1")).toBe("persist:neore-browser-agent-abc1");
        expect(["person", "agent-1"].every((id) => isProfileId(id))).toBe(true);

        for (const id of ["", "agent-", "agent-A", "agent-a/../person", "Person", 1]) {
            expect(isProfileId(id)).toBe(false);
        }

        expect(() => partitionOf("agent-../person")).toThrow("not a profile");
    });

    it("grants nothing, downloads nothing, and holds a page's requests to the address rules", () => {
        profileSession("person");

        const ses = fake.sessions.get("persist:neore-browser-person") as Record<string, (...args: unknown[]) => unknown>;
        const answer = vi.fn();
        const download = { preventDefault: vi.fn() };

        ses.request?.({}, "media", answer);
        expect(answer).toHaveBeenCalledWith(false);
        expect(ses.check?.()).toBe(false);
        expect(ses.device?.()).toBe(false);
        ses["will-download"]?.(download);
        expect(download.preventDefault).toHaveBeenCalledOnce();

        const web = contentsAt("https://example.com/");

        expect(cancelled({ resourceType: "xhr", url: "http://127.0.0.1:9229/json", webContents: web })).toBe(true);
        expect(cancelled({ resourceType: "xhr", url: "https://api.example.com/", webContents: web })).toBe(false);
        expect(cancelled({ resourceType: "mainFrame", url: "file:///etc/passwd", webContents: web })).toBe(true);
        // A frame from the internet inside a local page is not the local page.
        expect(
            cancelled({
                initiatorOrigin: "https://evil.example",
                resourceType: "xhr",
                url: "http://127.0.0.1:8788/",
                webContents: contentsAt("http://localhost:3000/"),
            }),
        ).toBe(true);
        // The PDF viewer speaks for the page it is in, no more and no less.
        const viewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";

        expect(cancelled({ initiatorOrigin: viewer, resourceType: "xhr", url: "http://localhost:3000/a.pdf", webContents: contentsAt("http://localhost:3000/a.pdf") })).toBe(false);
        expect(cancelled({ initiatorOrigin: viewer, resourceType: "xhr", url: "http://localhost:3000/a.pdf", webContents: web })).toBe(true);
        // No service worker is ever registered: its sockets would pass this hook unseen.
        const headers = vi.fn();

        (ses.headers as Handler)({ requestHeaders: { "Service-Worker": "script" } }, headers);
        (ses.headers as Handler)({ requestHeaders: { Accept: "*/*" } }, headers);
        expect(headers.mock.calls).toEqual([[{ cancel: true }], [{ cancel: false }]]);
        // A worker's request has no tab: it is judged by the origin that made it, and by nothing when there is none.
        expect(cancelled({ initiatorOrigin: "https://example.com", resourceType: "xhr", url: "http://localhost:3000/" })).toBe(true);
        expect(cancelled({ initiatorOrigin: "http://localhost:3000", resourceType: "xhr", url: "http://localhost:3000/a" })).toBe(false);
        expect(cancelled({ resourceType: "xhr", url: "http://localhost:3000/" })).toBe(true);
    });

    it("does not name the app to the sites", () => {
        expect(browserUserAgent("Mozilla/5.0 (X) Neore/1.2.3 Chrome/150.0 Electron/45.8.2 Safari/537.36")).toBe("Mozilla/5.0 (X) Chrome/150.0 Safari/537.36");
    });
});

describe("the panel's settings", () => {
    it("are off unless the file says exactly true", () => {
        expect(parseSettings("{}").enabled).toBe(false);
        expect(parseSettings('{"enabled":"true"}').enabled).toBe(false);
        expect(parseSettings("null").enabled).toBe(false);
        expect(parseSettings("not json").enabled).toBe(false);
        expect(parseSettings('{"enabled":true,"width":-4}')).toEqual({ enabled: true, width: 520 });
    });
});
