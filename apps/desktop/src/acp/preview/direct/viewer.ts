/**
 * A page that another computer of the person's shares, in a window here. It goes straight to that computer where the two reach each other, and through the relay
 * otherwise; when the direct way breaks off, the next request already goes through the relay, and the direct way is tried again now and then. The page
 * keeps its address, its storage and its cookies throughout (`door.ts`).
 */
import { setTimeout as setTimeoutAsync } from "node:timers/promises";

import type { Link } from "../link";
import { Caller } from "./caller";
import type { Door, Route } from "./door";
import { openDoor } from "./door";
import type { Place } from "./listener";
import type { RelayAccess } from "./routes";
import { directRoute, relayRoute } from "./routes";
import { guarded } from "../../../guarded";

/** How long the direct way is tried before the page opens through the relay. */
export const CONNECT_MS = 1500;
export const RETRY_MS = 30_000;
/** How often the direct way is tried again, with no other way there, before the page is given up. */
const MAX_ALONE = 4;

/** How often the relay is told that somebody looks. It gives up a share after ten minutes. */
export const STAY_MS = 60_000;

export interface SharedPage {
    /** Absent where direct connections are switched off on either side. */
    direct?: { key: Uint8Array; places: Place[] };
    /** The share's host on the relay's domain. */
    host: string;
    share: string;
}

export interface ViewerDependencies {
    connect: (place: Place & { key: Uint8Array; share: string }, signal: AbortSignal) => Promise<Link>;
    /** Enters at the relay. Resolves undefined when it lets nobody in. */
    enter: () => Promise<RelayAccess | undefined>;
    /** Whether the person lets computers of theirs connect directly. */
    isDirectOn: () => boolean;
    log: (message: string) => void;
    /** Told once when the share is over. */
    onEnded: () => void;
    /** Told which way is used now; undefined when there is none. */
    onRoute: (name: Route["name"] | undefined) => void;
    /** Tells the relay that somebody looks. `false` when the share is over. */
    stay: (access: RelayAccess) => Promise<boolean>;
}

export interface Viewer {
    close: () => void;
    /** Direct connections were switched on or off. */
    directChanged: () => void;
    door: Door;
}

/**
 * The first of the places that answers with the key. The others are given up. A failure takes the whole time however it came about: the site names the places,
 * and could tell from a quick one what is on the network and what is not.
 */
const firstOf = async ({ direct, share }: SharedPage, connect: ViewerDependencies["connect"]): Promise<Link | undefined> => {
    if (direct === undefined || direct.places.length === 0) {
        return undefined;
    }

    const others = new AbortController();
    const signal = AbortSignal.any([others.signal, AbortSignal.timeout(CONNECT_MS)]);
    const whole = setTimeoutAsync(CONNECT_MS);
    const { key, places } = direct;
    const tries = places.map(async (place) => await connect({ ...place, key, share }, signal));

    try {
        const link = await Promise.any(tries);

        // One that came second is not needed.
        for (const attempt of tries) {
            // eslint-disable-next-line unicorn/prefer-await -- each ends by itself
            attempt.then((other) => (other === link ? undefined : other.close())).catch(() => {});
        }

        return link;
    } catch {
        await whole;

        return undefined;
    } finally {
        others.abort();
    }
};

/**
 * Opens the way to a shared page. Resolves undefined when the relay lets nobody in: it is asked first, because the ticket is what shows that the site has a share
 * to open at all. Without one nothing on the network is touched.
 */
export const openViewer = async (page: SharedPage, dependencies: ViewerDependencies): Promise<Viewer | undefined> => {
    const there = `https://${page.host}`;
    const access = await dependencies.enter();

    if (access === undefined) {
        return undefined;
    }

    const state: { alone: number; direct?: Route; isClosed: boolean; isTrying: boolean; relay?: { access: RelayAccess; route: Route } } = {
        alone: 0,
        isClosed: false,
        isTrying: false,
        relay: { access, route: relayRoute(access) },
    };
    const current = (): Route | undefined => state.direct ?? state.relay?.route;

    const stay = async (): Promise<void> => {
        const { relay } = state;

        if (relay === undefined || state.isClosed) {
            return;
        }

        try {
            if ((await dependencies.stay(relay.access)) || state.isClosed) {
                return;
            }

            // The share is over, or others of the person's have taken the relay's places. The other computer ends its own connection with the share.
            relay.route.close();
            state.relay = undefined;

            if (state.direct === undefined) {
                dependencies.onEnded();
            }
        } catch {
            // Not to be reached now. The next one may be.
        }
    };

    const goDirect = async (): Promise<void> => {
        if (state.isTrying || state.direct !== undefined || !dependencies.isDirectOn()) {
            return;
        }

        state.isTrying = true;

        const link = await firstOf(page, dependencies.connect);

        state.isTrying = false;

        if (link === undefined) {
            return;
        }

        // Closed or switched off meanwhile.
        if (state.isClosed || !dependencies.isDirectOn()) {
            link.close();

            return;
        }

        const caller = new Caller(link, () => {
            state.direct = undefined;
            dependencies.log("[preview] the direct connection broke off");
            dependencies.onRoute(current()?.name);
            // It may have ended because the share did.
            void stay();
        });

        state.alone = 0;
        state.direct = directRoute(caller, there);
        dependencies.onRoute("direct");
    };

    const directChanged = (): void => {
        if (dependencies.isDirectOn()) {
            void goDirect();
        } else if (state.direct !== undefined) {
            state.direct.close();
            state.direct = undefined;
            dependencies.onRoute(current()?.name);
        }
    };

    await goDirect();

    const door = await openDoor(current, there);

    // Switched off meanwhile: nobody could tell this page yet.
    if (!dependencies.isDirectOn()) {
        directChanged();
    }

    const retry = setInterval(() => {
        if (current() === undefined) {
            state.alone += 1;
        }

        if (state.alone > MAX_ALONE) {
            dependencies.onEnded();
        } else {
            void goDirect();
        }
    }, RETRY_MS);
    const staying = setInterval(guarded(stay), STAY_MS);

    retry.unref();
    staying.unref();
    dependencies.onRoute(current()?.name);

    return {
        close: () => {
            state.isClosed = true;
            clearInterval(retry);
            clearInterval(staying);
            door.close();
            state.direct?.close();
            state.relay?.route.close();
        },
        directChanged,
        door,
    };
};
