/**
 * Opens a page that another computer of the person's shares in a window here. The site asks for it (`main.ts`), with what the backend gave it for the share: the
 * relay's address and a ticket, and where the other computer listens. All of it is checked again here, because a page of the site is what brings it.
 */
import { isShareId } from "@neore/preview-wire/tickets";

import type { PreviewWindowHandle } from "../controller";
import { HEADER } from "./door";
import type { Place } from "./listener";
import { isPlaceAddress, MAX_PLACES } from "./listener";
import type { Viewer, ViewerDependencies } from "./viewer";

export interface SharedPageRequest {
    direct?: { key: Uint8Array; places: Place[] };
    /** The share's host on the relay's domain. */
    host: string;
    port: number;
    share: string;
    ticket: string;
}

const TICKET = /^[\w-]+\.[\w-]+$/u;
const MAX_TICKET = 2048;
const KEY = /^[\da-f]{64}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isPort = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1024 && value <= 65_535;

const readPlace = (value: unknown): Place | undefined => {
    const { address, port } = isRecord(value) ? value : {};

    // Another computer's, never this one's nor one of the internet, whatever the site says.
    return typeof address === "string" && isPlaceAddress(address) && isPort(port) ? { address, port } : undefined;
};

const readDirect = (value: unknown): SharedPageRequest["direct"] => {
    const { key, places } = isRecord(value) ? value : {};

    if (typeof key !== "string" || !KEY.test(key) || !Array.isArray(places)) {
        return undefined;
    }

    return { key: Buffer.from(key, "hex"), places: places.slice(0, MAX_PLACES).map((place) => readPlace(place)).filter((place) => place !== undefined) };
};

/** The request of the site, or undefined for anything that is no share on this build's own domain. */
export const readSharedPage = (value: unknown, domain: string | undefined): SharedPageRequest | undefined => {
    if (domain === undefined || !isRecord(value)) {
        return undefined;
    }

    const { action, direct, port, ticket } = value;
    const share = typeof action === "string" ? URL.parse(action)?.hostname.split(".", 1)[0] : undefined;

    if (typeof ticket !== "string" || ticket.length > MAX_TICKET || !isShareId(share) || action !== `https://${share}.${domain}/__neore/enter` || !isPort(port) || !TICKET.test(ticket)) {
        return undefined;
    }

    const found = readDirect(direct);

    return { ...found !== undefined && { direct: found }, host: `${share}.${domain}`, port, share, ticket };
};

/** A few pages at once. Each is a window with a server behind it. */
const MAX_WINDOWS = 4;

const ROUTES = { direct: "directly from your computer", relay: "through Neore's relay" } as const;

export const sharedTitle = (port: number, route: keyof typeof ROUTES | undefined): string =>
    `Port ${String(port)} on your other computer (${route === undefined ? "not connected" : ROUTES[route]})`;

export interface SharedWindowsDependencies {
    log: (message: string) => void;
    openViewer: (page: Omit<SharedPageRequest, "port">, events: Pick<ViewerDependencies, "onEnded" | "onRoute">) => Promise<Viewer | undefined>;
    openWindow: (
        target: { host: string; origin: string; url: string },
        options: { header: { name: string; value: string }; title: string },
    ) => PreviewWindowHandle & { setTitle: (title: string) => void };
}

export class SharedWindows {
    private readonly viewers = new Set<Viewer>();

    private readonly windows = new Map<string, PreviewWindowHandle | undefined>();

    public constructor(private readonly dependencies: SharedWindowsDependencies) {}

    /** The person switched direct connections on or off: the open pages change their way at once. */
    public directChanged(): void {
        for (const viewer of this.viewers) {
            viewer.directChanged();
        }
    }

    /** `false` when there is no way to the page, or as many windows as there may be. */
    public async open({ port, ...page }: SharedPageRequest): Promise<boolean> {
        const { share } = page;

        if (this.windows.has(share)) {
            this.windows.get(share)?.focus();

            return true;
        }

        if (this.windows.size >= MAX_WINDOWS) {
            return false;
        }

        this.windows.set(share, undefined);

        const state: { handle?: PreviewWindowHandle & { setTitle: (title: string) => void }; route?: keyof typeof ROUTES } = {};
        let viewer: Viewer | undefined;

        try {
            viewer = await this.dependencies.openViewer(
                page,
                {
                    onEnded: () => state.handle?.close(),
                    onRoute: (route) => {
                        state.route = route;
                        state.handle?.setTitle(sharedTitle(port, route));
                    },
                },
            );
        } catch {
            viewer = undefined;
        }

        if (viewer === undefined) {
            this.windows.delete(share);
            this.dependencies.log("[preview] a shared page could not be reached");

            return false;
        }

        const { door } = viewer;
        const opened = viewer;
        const handle = this.dependencies.openWindow(
            { host: new URL(door.origin).host, origin: door.origin, url: `${door.origin}/` },
            { header: { name: HEADER, value: door.header }, title: sharedTitle(port, state.route) },
        );

        state.handle = handle;
        this.viewers.add(opened);
        this.windows.set(share, handle);
        handle.onClosed(() => {
            this.windows.delete(share);
            this.viewers.delete(opened);
            opened.close();
        });

        return true;
    }
}
