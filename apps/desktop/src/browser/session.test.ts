import type { Session } from "electron";
import { describe, expect, it, vi } from "vitest";

import { errorsOf, watchPageErrors } from "./agent/page-errors";
import type { DownloadIo } from "./downloads";
import { isProfileId, partitionOf } from "./profile";
import { beginRound } from "./request-rounds";
import { browserUserAgent, insistsOnTrust, profileSession, registerPage } from "./session";
import { parseSettings } from "./settings";
import { SiteAccess, siteAccess } from "./site-access";

type Filter = (details: Record<string, unknown>, callback: (answer: { cancel: boolean }) => void) => void;

const fake = vi.hoisted(() => {
    return { askSystem: vi.fn(async () => true), request: vi.fn(), sessions: new Map<string, Record<string, unknown>>() };
});

vi.mock("electron", () => {
    const fromPartition = (name: string) => {
        const existing = fake.sessions.get(name);

        if (existing !== undefined) {
            return existing;
        }

        let userAgent = "Mozilla/5.0 Chrome/150.0 Electron/45.8.2 Safari/537.36";
        const ses: Record<string, unknown> = {
            getUserAgent: () => userAgent,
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
            // Kept, so a test sees what the session says after the panel changed it.
            setUserAgent: vi.fn((value: string) => {
                userAgent = value;
            }),
            webRequest: {
                onBeforeRequest: (filter: unknown) => {
                    ses.filter = filter;
                },
                onBeforeSendHeaders: (filter: unknown) => {
                    ses.headers = filter;
                },
                onCompleted: (listener: unknown) => {
                    ses.completed = listener;
                },
                onErrorOccurred: (listener: unknown) => {
                    ses.failed = listener;
                },
                onHeadersReceived: (filter: unknown) => {
                    ses.received = filter;
                },
            },
        };

        fake.sessions.set(name, ses);

        return ses;
    };

    return { net: { request: fake.request }, session: { fromPartition }, systemPreferences: { askForMediaAccess: fake.askSystem } };
});

const downloads: DownloadIo = { folder: "/nowhere", mark: vi.fn(), pickPath: vi.fn() };

const contentsAt = (url: string) => {
    return { getURL: () => url, isDestroyed: () => false, isFocused: () => true };
};

type Handler = (...args: unknown[]) => unknown;

const handlersOf = (partition: string) =>
    fake.sessions.get(`persist:neore-browser-${partition}`) as unknown as { check: Handler; request: Handler; "will-download": Handler };

const requestPermission = async (partition: string, contents: unknown, permission: string, details: unknown): Promise<unknown> =>
    await new Promise((resolve) => {
        handlersOf(partition).request(contents, permission, resolve, details);
    });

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

    it("grants no device and no permission by itself, and holds a page's requests to the address rules", () => {
        profileSession("person", downloads);

        expect((fake.sessions.get("persist:neore-browser-person")?.device as Handler)()).toBe(false);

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

        expect(
            cancelled({
                initiatorOrigin: viewer,
                resourceType: "xhr",
                url: "http://localhost:3000/a.pdf",
                webContents: contentsAt("http://localhost:3000/a.pdf"),
            }),
        ).toBe(false);
        expect(cancelled({ initiatorOrigin: viewer, resourceType: "xhr", url: "http://localhost:3000/a.pdf", webContents: web })).toBe(true);
        // No service worker is ever registered: its sockets would pass this hook unseen.
        const headers = vi.fn();
        const ses = fake.sessions.get("persist:neore-browser-person") as unknown as { headers: Handler };

        ses.headers({ requestHeaders: { "Service-Worker": "script" } }, headers);
        ses.headers({ requestHeaders: { Accept: "*/*" } }, headers);
        expect(headers.mock.calls).toEqual([[{ cancel: true }], [{ cancel: false }]]);
        // A worker's request has no tab: it is judged by the origin that made it, and by nothing when there is none.
        expect(cancelled({ initiatorOrigin: "https://example.com", resourceType: "xhr", url: "http://localhost:3000/" })).toBe(true);
        expect(cancelled({ initiatorOrigin: "http://localhost:3000", resourceType: "xhr", url: "http://localhost:3000/a" })).toBe(false);
        expect(cancelled({ resourceType: "xhr", url: "http://localhost:3000/" })).toBe(true);
    });

    it("brings nothing from an address opened in spite of its certificate into a page that does not say it is not secure", () => {
        profileSession("person", downloads);
        siteAccess.trustCertificate("person", "https://api.example:8443", "AB");

        const reaches = (page: string | undefined, url = "https://api.example:8443/x"): boolean =>
            !cancelled({ resourceType: "xhr", url, ...(page !== undefined && { webContents: contentsAt(page) }) });

        expect(reaches("https://api.example:8443/")).toBe(true);
        expect(reaches("http://app.example/")).toBe(true);
        expect(reaches("https://app.example/")).toBe(false);
        expect(reaches("https://app.example/", "wss://api.example:8443/x")).toBe(false);
        expect(reaches("about:blank")).toBe(false);
        expect(reaches(undefined)).toBe(false);
        expect(reaches("https://app.example/", "https://api.example/x")).toBe(true);

        siteAccess.forgetProfile("person");
        expect(reaches("https://app.example/")).toBe(true);
    });

    it("asks Chromium whether a host insists on trust, and sends nothing for it", async () => {
        const ses = profileSession("agent-strict", downloads);
        const { filter, headers } = ses as unknown as { filter: Filter; headers: Filter };
        const cancels = (hook: Filter, url: string): boolean => {
            const callback = vi.fn();

            hook({ requestHeaders: {}, resourceType: "other", url }, callback);

            return (callback.mock.calls[0]?.[0] as { cancel: boolean }).cancel;
        };
        const answers: [string, unknown, boolean][] = [
            ["redirect", undefined, true],
            ["response", undefined, true],
            ["error", new Error("net::ERR_BLOCKED_BY_CLIENT"), false],
            ["error", new Error("net::ERR_FAILED"), true],
        ];
        const asked: string[] = [];

        for (const [event, value, isStrict] of answers) {
            fake.request.mockImplementationOnce(({ url }: { url: string }) => {
                asked.push(url);
                // It gets as far as its headers, also to a host on this network, and no further.
                expect([cancels(filter, url), cancels(headers, url)]).toEqual([false, true]);

                return {
                    end: vi.fn(),
                    on: (name: string, listener: (value: unknown) => void) => {
                        if (name === event) {
                            listener(value);
                        }
                    },
                };
            });

            // eslint-disable-next-line no-await-in-loop -- one answer after the other
            await expect(insistsOnTrust(ses, "printer.lan")).resolves.toBe(isStrict);
        }

        // An address no page can guess, and only for as long as it is asked.
        expect(new Set(asked).size).toBe(4);
        expect(cancels(filter, asked[0] ?? "")).toBe(true);
    });

    it("asks once per site for the camera, for the page itself and only for what it wants", async () => {
        profileSession("person", downloads);

        const contents = contentsAt("https://meet.example/room");
        const ask = vi.fn(async () => await { allow: true });
        const wants = (requestingUrl: string, ...mediaTypes: string[]) => requestPermission("person", contents, "media", { mediaTypes, requestingUrl });

        // A page that is not one of the panel's has nobody to ask.
        await expect(wants("https://meet.example/room", "video")).resolves.toBe(false);
        registerPage(contents as never, { ask, notify: vi.fn() });
        await expect(wants("https://ads.example/frame", "video")).resolves.toBe(false);
        await expect(wants("https://meet.example/room")).resolves.toBe(false);
        await expect(requestPermission("person", contents, "geolocation", { requestingUrl: "https://meet.example/room" })).resolves.toBe(false);
        expect(ask).not.toHaveBeenCalled();

        await expect(wants("https://meet.example/room", "video")).resolves.toBe(true);
        await expect(wants("https://meet.example/room", "video")).resolves.toBe(true);
        expect(ask.mock.calls).toEqual([[{ camera: true, kind: "media", microphone: false, site: "https://meet.example" }]]);

        const { check } = handlersOf("person");

        expect(check(contents, "media", "https://meet.example/", { mediaType: "video" })).toBe(true);
        expect(check(contents, "media", "https://meet.example/", { mediaType: "audio" })).toBe(false);
        expect(check(contents, "media", "https://ads.example/", { mediaType: "video" })).toBe(false);
        expect(check(null, "media", "https://meet.example/", { mediaType: "video" })).toBe(false);
        // Another profile was asked nothing, so it was given nothing.
        expect(siteAccess.mediaOf("agent-a1", "https://meet.example")).toEqual({ camera: false, microphone: false });
        siteAccess.revokeMedia("person", "https://meet.example");
        expect(check(contents, "media", "https://meet.example/", { mediaType: "video" })).toBe(false);
    });

    it("refuses a camera request whose question failed, so the page is not left waiting for an answer", async () => {
        profileSession("person", downloads);

        const contents = contentsAt("https://failing.example/room");
        const ask = vi.fn(async () => {
            throw new Error("the panel was closed");
        });

        registerPage(contents as never, { ask, notify: vi.fn() });

        await expect(requestPermission("person", contents, "media", { mediaTypes: ["video"], requestingUrl: "https://failing.example/room" })).resolves.toBe(false);
        expect(ask).toHaveBeenCalledOnce();
    });

    it("saves nothing for an agent's page", () => {
        profileSession("agent-a1", downloads);

        const contents = contentsAt("https://example.com/");
        const event = { preventDefault: vi.fn() };
        const ask = vi.fn();

        registerPage(contents as never, { ask, notify: vi.fn() });
        handlersOf("agent-a1")["will-download"](event, {}, contents);
        expect(event.preventDefault).toHaveBeenCalledOnce();
        expect(ask).not.toHaveBeenCalled();
    });

    it("tells an agent's page what failed in it, and keeps nothing of the person's", () => {
        const errorsAfter = (profile: string): string | undefined => {
            const mainFrame = {};
            const webContents = { mainFrame, on: vi.fn() } as unknown as Parameters<typeof errorsOf>[0];
            const request = { frame: { top: mainFrame }, method: "GET", resourceType: "xhr", url: "http://localhost:3000/a", webContents };

            profileSession(profile, downloads);
            watchPageErrors(webContents, profile);

            const ses = fake.sessions.get(`persist:neore-browser-${profile}`) as unknown as { completed: Handler; failed: Handler };

            ses.completed({ ...request, error: "", id: 1, statusCode: 500 });
            ses.failed({ ...request, error: "net::ERR_CONNECTION_RESET", id: 2 });

            return errorsOf(webContents, false);
        };

        expect(errorsAfter("agent-bot1")).toContain("request: 500 GET http://localhost:3000/a\n- request: net::ERR_CONNECTION_RESET GET");
        expect(errorsAfter("person")).toBeUndefined();
    });

    it("does not name the app to the sites", () => {
        expect(browserUserAgent("Mozilla/5.0 (X) Neore/1.2.3 Chrome/150.0 Electron/45.8.2 Safari/537.36")).toBe("Mozilla/5.0 (X) Chrome/150.0 Safari/537.36");
    });

    it("gives Google's sign-in the session's own user agent, and every other request the cleaned one", () => {
        // A profile of its own, so its session is locked down in this test.
        profileSession("agent-ua1", downloads);

        const ses = fake.sessions.get("persist:neore-browser-agent-ua1") as unknown as { headers: Handler; setUserAgent: ReturnType<typeof vi.fn> };
        const own = "Mozilla/5.0 Chrome/150.0 Electron/45.8.2 Safari/537.36";
        const answer = (url: string, requestHeaders: Record<string, string>): unknown => {
            const callback = vi.fn();

            ses.headers({ requestHeaders, url }, callback);

            return callback.mock.calls[0]?.[0];
        };

        expect(ses.setUserAgent).toHaveBeenCalledWith("Mozilla/5.0 Chrome/150.0 Safari/537.36");
        expect(answer("https://accounts.google.com/v3/signin/identifier", { Accept: "*/*", "User-Agent": "Chrome" })).toEqual({
            requestHeaders: { Accept: "*/*", "User-Agent": own },
        });
        // Whatever the header is called, it is the one replaced.
        expect(answer("https://accounts.google.com/", { "user-agent": "Chrome" })).toEqual({ requestHeaders: { "user-agent": own } });

        for (const url of ["https://www.google.com/", "https://accounts.google.com.evil.example/", "http://accounts.google.com/", "https://example.com/?accounts.google.com"]) {
            expect(answer(url, { "User-Agent": "Chrome" })).toEqual({ cancel: false });
        }

        // A service worker stays refused there too.
        expect(answer("https://accounts.google.com/sw.js", { "Service-Worker": "script" })).toEqual({ cancel: true });
    });
});

describe("what sites may do", () => {
    it("is kept per profile and forgotten with it", () => {
        const access = new SiteAccess();

        access.allowMedia("agent-a", "https://x.example", { camera: true, microphone: false });
        access.allowMedia("agent-a", "https://x.example", { camera: false, microphone: true });
        access.keepLogin("agent-a", "https://x.example", "R", { password: "p", username: "u" });
        access.keepLogin("agent-ab", "https://x.example", "R", { password: "p", username: "u" });
        expect(access.mediaOf("agent-a", "https://x.example")).toEqual({ camera: true, microphone: true });

        access.forgetProfile("agent-a");
        expect(access.mediaOf("agent-a", "https://x.example")).toEqual({ camera: false, microphone: false });
        expect(access.login("agent-a", "https://x.example", "R")).toBeUndefined();
        expect(access.login("agent-ab", "https://x.example", "R")).toBeDefined();
    });
});

describe("an answer that comes after the profile was signed out", () => {
    const cancels = (filter: unknown, details: Record<string, unknown>): boolean => {
        let isCancelled = false;

        (filter as Filter)(details, ({ cancel }) => {
            isCancelled = cancel;
        });

        return isCancelled;
    };

    it("is refused with its cookies, a redirect of it too, and one to a later request is not", () => {
        const ses = profileSession("agent-late", downloads) as unknown as Record<string, unknown> & Session;
        const send = (id: number) => cancels(ses.filter, { id, resourceType: "mainFrame", url: "https://a.example/" });
        const answer = (id: number) => cancels(ses.received, { id });

        send(1);
        send(2);

        expect(answer(1)).toBe(false);

        (ses.completed as (details: { id: number }) => void)({ id: 1 });
        beginRound(ses);

        // Followed by a redirect after the sign-out: still the old request.
        send(2);

        expect(answer(2)).toBe(true);

        send(3);

        expect(answer(3)).toBe(false);
    });
});

describe("the panel's settings", () => {
    it("are off unless the file says exactly true", () => {
        expect(parseSettings("{}").enabled).toBe(false);
        expect(parseSettings('{"enabled":"true"}').enabled).toBe(false);
        expect(parseSettings("null").enabled).toBe(false);
        expect(parseSettings("not json").enabled).toBe(false);
        // It cannot say any more whether a sign-out is owed.
        expect(parseSettings("not json").signOut).toBe(true);
        expect(parseSettings("{}").signOut).toBe(false);
        expect(parseSettings('{"enabled":true,"width":-4}')).toEqual({ agents: {}, enabled: true, record: false, signOut: false, width: 520 });
        // Whose the profiles are: null is an answer, anything but an id is none.
        expect(parseSettings('{"pairedAs":null}').pairedAs).toBeNull();
        expect(parseSettings('{"pairedAs":"dev1"}').pairedAs).toBe("dev1");
        expect(parseSettings('{"pairedAs":7}')).not.toHaveProperty("pairedAs");
        // Nor does a word like `true` start a recording.
        expect(parseSettings('{"enabled":true,"record":"true"}').record).toBe(false);
    });
});
