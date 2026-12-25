/**
 * The rules of a browser profile's session. A page in it is hostile: it gets no Node, no preload, no permission, no device and no
 * download, and a page from the internet reaches nothing on this computer or its network (`address.ts`).
 */
import type { OnBeforeRequestListenerDetails, Session } from "electron";
import { session as electronSession } from "electron";

import { allowsRequest, isPdfViewer, parsePageUrl } from "./address.js";
import { partitionOf } from "./profile.js";

/** Sites judge the browser by this string: Chromium's own, without the app's and Electron's names, which many refuse. */
export const browserUserAgent = (raw: string): string => raw.replaceAll(/ (?:Electron|Neore|@neore\/desktop)\/\S+/gu, "");

/**
 * Who asks for a request: the tab's page, and the origin that made it. Both have to be allowed: a frame from the internet inside a
 * local page is not the local page, and a request with no tab (a worker's) has only its origin.
 */
const askersOf = ({ initiatorOrigin, webContents }: OnBeforeRequestListenerDetails): string[] => {
    const page = webContents === undefined || webContents.isDestroyed() ? undefined : webContents.getURL();
    // The PDF viewer asks for the page it is drawn in.
    const askers = [page, initiatorOrigin].filter((asker) => asker !== undefined && !isPdfViewer(asker)) as string[];

    return askers.length === 0 ? [""] : askers;
};

const lockDown = (ses: Session): void => {
    ses.webRequest.onBeforeRequest((details, callback) => {
        // The tab's own page is judged as a navigation (`page-view.ts`), which knows whose profile it is.
        const allowed =
            details.resourceType === "mainFrame"
                ? parsePageUrl(details.url) !== undefined
                : askersOf(details).every((asker) => allowsRequest(asker, details.url));

        callback({ cancel: !allowed });
    });
    // A service worker's sockets pass the hook above unseen, so none is ever registered: its script is asked for with this header.
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const isServiceWorker = Object.keys(details.requestHeaders).some((name) => name.toLowerCase() === "service-worker");

        callback({ cancel: isServiceWorker });
    });
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_request, callback) => callback(null));
    // The spell checker would download dictionaries.
    ses.setSpellCheckerEnabled(false);
    ses.setUserAgent(browserUserAgent(ses.getUserAgent()));
    ses.on("will-download", (event) => event.preventDefault());
};

/** The sessions already locked down: a partition is one session for the app's life. */
const locked = new WeakSet<Session>();

export const profileSession = (profile: string): Session => {
    const ses = electronSession.fromPartition(partitionOf(profile));

    if (!locked.has(ses)) {
        locked.add(ses);
        lockDown(ses);
    }

    return ses;
};
