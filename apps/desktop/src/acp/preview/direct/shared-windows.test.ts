/* eslint-disable sonarjs/no-hardcoded-ip -- addresses on private networks are what is under test */
import { createShareId } from "@neore/preview-wire/tickets";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SharedPageRequest, SharedWindowsDependencies } from "./shared-windows";
import { readSharedPage, sharedTitle, SharedWindows } from "./shared-windows";

const DOMAIN = "previews.example";
const SHARE = createShareId();
const KEY = "0a".repeat(32);
const ASKED = {
    action: `https://${SHARE}.${DOMAIN}/__neore/enter`,
    direct: { key: KEY, places: [{ address: "192.168.1.4", port: 40_000 }] },
    port: 5173,
    ticket: "a.b",
};

describe("what the site may ask for", () => {
    it("is a share on this build's own domain, with places on private networks alone", () => {
        expect(readSharedPage(ASKED, DOMAIN)).toEqual({
            direct: { key: Buffer.from(KEY, "hex"), places: ASKED.direct.places },
            host: `${SHARE}.${DOMAIN}`,
            port: 5173,
            share: SHARE,
            ticket: "a.b",
        });
        expect(readSharedPage({ ...ASKED, direct: undefined }, DOMAIN)).not.toHaveProperty("direct");
        expect(
            readSharedPage(
                {
                    ...ASKED,
                    direct: {
                        key: KEY,
                        places: [{ address: "8.8.8.8", port: 40_000 }, { address: "evil.example", port: 40_000 }, { address: "127.0.0.1", port: 40_000 }, { address: "::1", port: 40_000 }, { address: "::ffff:10.0.0.1", port: 40_000 }, { address: "10.0.0.1", port: 22 }, { address: "10.0.0.1", port: 40_000 }, null],
                    },
                },
                DOMAIN,
            )?.direct?.places,
        ).toEqual([{ address: "10.0.0.1", port: 40_000 }]);
    });

    it.each([
        ["another domain", { action: `https://${SHARE}.evil.example/__neore/enter` }],
        ["another path", { action: `https://${SHARE}.${DOMAIN}/other` }],
        ["another port of it", { action: `https://${SHARE}.${DOMAIN}:8443/__neore/enter` }],
        ["no share", { action: `https://tunnel.${DOMAIN}/__neore/enter` }],
        ["a ticket that would break a header", { ticket: "a.b\r\nx: y" }],
        ["a port that is none", { port: "5173" }],
    ])("is not %s", (_name, over) => {
        expect(readSharedPage({ ...ASKED, ...over }, DOMAIN)).toBeUndefined();
    });

    it("is nothing in a build without a domain", () => {
        expect(readSharedPage(ASKED, undefined)).toBeUndefined();
        expect(readSharedPage("text", DOMAIN)).toBeUndefined();
    });
});

const close = vi.fn();
const openViewer = vi.fn<SharedWindowsDependencies["openViewer"]>();
const openWindow = vi.fn<SharedWindowsDependencies["openWindow"]>();
const handles: { close: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn>; leave: () => void; setTitle: ReturnType<typeof vi.fn> }[] = [];
const directChanged = vi.fn();
const create = () => new SharedWindows({ log: () => {}, openViewer, openWindow });
const page = (share = SHARE): SharedPageRequest => {
    return { direct: { key: Buffer.alloc(32), places: [] }, host: `${share}.${DOMAIN}`, port: 5173, share, ticket: "a.b" };
};

beforeEach(() => {
    handles.length = 0;
    directChanged.mockReset();
    close.mockReset();
    openViewer.mockReset().mockImplementation(async (_page, { onRoute }) => {
        onRoute("direct");

        return await { close, directChanged, door: { close: () => {}, header: "word", origin: "http://127.0.0.1:41000" } };
    });
    openWindow.mockReset().mockImplementation(() => {
        const listeners: (() => void)[] = [];
        const leave = (): void => {
            for (const listener of listeners) {
                listener();
            }
        };
        const handle = { close: vi.fn(leave), focus: vi.fn(), leave, onClosed: (listener: () => void) => {
                listeners.push(listener);
            }, setShared: vi.fn(), setTitle: vi.fn() };

        handles.push(handle);

        return handle;
    });
});

describe("the windows of pages on another computer", () => {
    it("open at a door of their own with its word, say by which way they go, and take the way down with them", async () => {
        const windows = create();

        await expect(windows.open(page())).resolves.toBe(true);
        expect(openWindow).toHaveBeenCalledWith(
            { host: "127.0.0.1:41000", origin: "http://127.0.0.1:41000", url: "http://127.0.0.1:41000/" },
            { header: { name: "x-neore-door", value: "word" }, title: sharedTitle(5173, "direct") },
        );
        openViewer.mock.calls[0]?.[1].onRoute("relay");
        expect(handles[0]?.setTitle).toHaveBeenCalledWith("Port 5173 on your other computer (through Neore's relay)");

        // Asked for again it comes to the front.
        await expect(windows.open(page())).resolves.toBe(true);
        expect(handles).toHaveLength(1);
        expect(handles[0]?.focus).toHaveBeenCalledWith();

        openViewer.mock.calls[0]?.[1].onEnded();
        expect(handles[0]?.close).toHaveBeenCalledWith();
        expect(close).toHaveBeenCalledTimes(1);
        await windows.open(page());
        expect(handles).toHaveLength(2);
    });

    it("hear at once when the person switches direct connections, as long as they are open", async () => {
        const windows = create();

        await windows.open(page());
        windows.directChanged();
        expect(directChanged).toHaveBeenCalledTimes(1);
        handles[0]?.leave();
        windows.directChanged();
        expect(directChanged).toHaveBeenCalledTimes(1);
    });

    it("are not opened without a way, nor more than a few", async () => {
        const windows = create();

        openViewer.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("no"));
        await expect(windows.open(page())).resolves.toBe(false);
        await expect(windows.open(page())).resolves.toBe(false);

        const shares = Array.from({ length: 5 }, () => createShareId());
        const opened = await Promise.all(shares.map(async (share) => await windows.open(page(share))));

        expect(opened).toEqual([true, true, true, true, false]);
    });
});
