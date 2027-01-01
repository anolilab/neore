/**
 * The rules of a browser profile's session. A page in it is hostile: it gets no Node, no preload and no device, its camera,
 * microphone and downloads only when the person says so (`questions.ts`), and a page from the internet reaches nothing on this
 * computer or its network (`address.ts`).
 */
import { randomUUID } from "node:crypto";

import type { MediaAccessPermissionRequest, OnBeforeRequestListenerDetails, Session, WebContents } from "electron";
import { net, session as electronSession, systemPreferences } from "electron";

import { guarded } from "../guarded.js";
import { allowsRequest, isPdfViewer, parsePageUrl } from "./address.js";
import { noteRequest } from "./agent/page-errors.js";
import { secureAddress } from "./certificate.js";
import type { DownloadIo } from "./downloads.js";
import { runDownload } from "./downloads.js";
import { partitionOf, PERSON_PROFILE } from "./profile.js";
import type { SiteAnswer, SiteQuestion } from "./questions.js";
import { isLateAnswer, requestEnded, requestSent, roundOf } from "./request-rounds.js";
import type { MediaAccess } from "./site-access.js";
import { siteAccess } from "./site-access.js";

/** Sites judge the browser by this string: Chromium's own, without the app's and Electron's names, which many refuse. */
export const browserUserAgent = (raw: string): string => raw.replaceAll(/ (?:Electron|Neore|@neore\/desktop)\/\S+/gu, "");

/**
 * Google's sign-in refuses the cleaned string after the email step ("This browser or app may not be secure"); the session's own
 * string (the app's name and version, and `Electron/`) gets its lighter sign-in, which does not refuse it there. Adding `sec-ch-ua`
 * hints with Chromium's brands did not change the refusal.
 */
const GOOGLE_SIGN_IN = "accounts.google.com";

/** The request's headers with the session's own user agent when it goes to Google's sign-in; undefined leaves them as they are. */
const signInHeaders = (address: string, headers: Record<string, string>, own: string): Record<string, string> | undefined => {
    const url = URL.parse(address);

    if (url?.protocol !== "https:" || url.hostname !== GOOGLE_SIGN_IN) {
        return undefined;
    }

    const name = Object.keys(headers).find((key) => key.toLowerCase() === "user-agent") ?? "User-Agent";

    return { ...headers, [name]: own };
};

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

/**
 * Whether a request would bring something from an address the person opened in spite of its certificate into a page that does not say it is not
 * secure. Judged here and not when the certificate is: a connection that is open already serves any page of the profile without asking again.
 */
const hidesUntrusted = (profile: string, { url, webContents }: OnBeforeRequestListenerDetails): boolean => {
    const isUntrusted = (raw: string): boolean => siteAccess.certificateOf(profile, secureAddress(raw) ?? "") !== undefined;
    const page = webContents === undefined || webContents.isDestroyed() ? "" : webContents.getURL();

    return isUntrusted(url) && !isUntrusted(page) && !page.startsWith("http://");
};

/** Requests that are only made to see what Chromium does with them. None is sent. */
const probes = new Set<string>();

/**
 * Whether a host has told browsers to open it over a checked connection only (HSTS), itself or on Chromium's list. Electron has no question for it, but
 * Chromium turns a plain `http:` request to such a host into an `https:` one before anything is sent; any other is stopped there. In doubt it is one.
 */
export const insistsOnTrust = async (ses: Session, hostname: string): Promise<boolean> => {
    const probe = `http://${hostname}/${randomUUID()}`;

    probes.add(probe);

    try {
        return await new Promise((resolve) => {
            const request = net.request({ redirect: "manual", session: ses, url: probe });

            request.on("redirect", () => resolve(true));
            request.on("response", () => resolve(true));
            request.on("error", ({ message }) => resolve(message !== "net::ERR_BLOCKED_BY_CLIENT"));
            request.end();
        });
    } finally {
        probes.delete(probe);
    }
};

/** How a session reaches the tab a request came from. Only the panel's own pages have one; anything else is refused. */
export interface PageHost {
    ask: (question: SiteQuestion) => Promise<SiteAnswer>;
    /** Says something in the panel's status line. */
    notify: (text: string) => void;
}

const hosts = new WeakMap<WebContents, PageHost>();

export const registerPage = (contents: WebContents, host: PageHost): void => {
    hosts.set(contents, host);
};

const originOf = (raw: string | undefined): string | undefined => {
    const url = raw === undefined ? null : URL.parse(raw);

    return url === null || url.origin === "null" ? undefined : url.origin;
};

const DEVICES = ["camera", "microphone"] as const;

/** The devices one of them lists. */
const devicesOf = ({ camera, microphone }: MediaAccess): (typeof DEVICES)[number][] => DEVICES.filter((device) => (device === "camera" ? camera : microphone));

/** Asks macOS, which asks the person once for the app itself. Elsewhere the capture fails by itself where the system forbids it. */
const systemAllows = async (access: MediaAccess): Promise<string | undefined> => {
    if (process.platform !== "darwin") {
        return undefined;
    }

    const devices = devicesOf(access);

    for (const device of devices) {
        // eslint-disable-next-line no-await-in-loop -- one system prompt after the other
        if (!(await systemPreferences.askForMediaAccess(device))) {
            return `macOS does not let Neore use the ${device}. Turn it on in System Settings → Privacy & Security.`;
        }
    }

    return undefined;
};

/** Camera and microphone: asked once per site while the app runs, for the page itself and never for a frame of another site in it. */
const decideMedia = async (ses: Session, profile: string, contents: WebContents, request: MediaAccess, asking: string | undefined): Promise<boolean> => {
    const origin = originOf(contents.getURL());
    const host = hosts.get(contents);

    if (host === undefined || origin === undefined || origin !== asking || (!request.camera && !request.microphone)) {
        return false;
    }

    const round = roundOf(ses);
    const allowed = devicesOf(siteAccess.mediaOf(profile, origin));

    if (devicesOf(request).some((device) => !allowed.includes(device))) {
        const { allow } = await host.ask({ ...request, kind: "media", site: origin });

        if (!allow) {
            return false;
        }
    }

    const refusal = await systemAllows(request);

    if (refusal !== undefined) {
        host.notify(refusal);

        return false;
    }

    // The profile was signed out while the person or the system was asked.
    if (round !== roundOf(ses)) {
        return false;
    }

    siteAccess.allowMedia(profile, origin, request);

    return true;
};

const lockDown = (ses: Session, profile: string, downloads: DownloadIo): void => {
    const ownUserAgent = ses.getUserAgent();

    ses.webRequest.onBeforeRequest((details, callback) => {
        requestSent(ses, details.id);

        // The tab's own page is judged as a navigation (`page-view.ts`), which knows whose profile it is.
        const allowed =
            details.resourceType === "mainFrame"
                ? parsePageUrl(details.url) !== undefined
                : askersOf(details).every((asker) => allowsRequest(asker, details.url)) && !hidesUntrusted(profile, details);

        callback({ cancel: !allowed && !probes.has(details.url) });
    });
    // A service worker's sockets pass the hook above unseen, so none is ever registered: its script is asked for with this header.
    // Google's sign-in gets the session's own user agent (`signInHeaders`). A session keeps one listener per event: both live here.
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const isStopped =
            probes.has(details.url) || Object.keys(details.requestHeaders).some((name) => name.toLowerCase() === "service-worker");
        const requestHeaders = isStopped ? undefined : signInHeaders(details.url, details.requestHeaders, ownUserAgent);

        callback(requestHeaders === undefined ? { cancel: isStopped } : { requestHeaders });
    });
    ses.webRequest.onHeadersReceived((details, callback) => callback({ cancel: isLateAnswer(ses, details.id) }));
    // Both also tell an agent's page what failed in it (`agent/page-errors.ts`).
    ses.webRequest.onCompleted((details) => {
        requestEnded(ses, details.id);
        noteRequest(details);
    });
    ses.webRequest.onErrorOccurred((details) => {
        requestEnded(ses, details.id);
        noteRequest(details);
    });
    ses.setPermissionRequestHandler(
        guarded(
            async (contents, permission, callback, details) => {
                if (permission === "clipboard-sanitized-write") {
                    // A copy button. Only for the page that has the keyboard, so one in the background cannot change what is pasted.
                    callback(contents.isFocused());

                    return;
                }

                const { mediaTypes = [], requestingUrl } = details as MediaAccessPermissionRequest;
                const request = { camera: mediaTypes.includes("video"), microphone: mediaTypes.includes("audio") };

                callback(permission === "media" && (await decideMedia(ses, profile, contents, request, originOf(requestingUrl))));
            },
            // A question that failed is a refusal: a page waiting for a permission is held until the callback is called.
            (_error, _contents, _permission, callback) => {
                callback(false);
            },
        ),
    );
    // Chromium asks this first and makes a request when the answer is no.
    ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
        const origin = originOf(requestingOrigin);

        if (contents === null || origin === undefined || origin !== originOf(contents.getURL())) {
            return false;
        }

        if (permission === "clipboard-sanitized-write") {
            return contents.isFocused();
        }

        const access = siteAccess.mediaOf(profile, origin);

        return permission === "media" && ((details.mediaType === "video" && access.camera) || (details.mediaType === "audio" && access.microphone));
    });
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_request, callback) => callback(null));
    // The spell checker would download dictionaries.
    ses.setSpellCheckerEnabled(false);
    ses.setUserAgent(browserUserAgent(ownUserAgent));
    ses.on(
        "will-download",
        guarded(async (event, item, contents) => {
            const host = hosts.get(contents);

            // An agent's page saves nothing on this computer.
            if (host === undefined || profile !== PERSON_PROFILE) {
                event.preventDefault();

                return;
            }

            const result = await runDownload(item, { from: originOf(item.getURL()), site: originOf(contents.getURL()) ?? "This page" }, host.ask, downloads);

            if (result !== undefined) {
                host.notify(result);
            }
        }),
    );
};

/** The sessions already locked down: a partition is one session for the app's life. */
const locked = new WeakSet<Session>();

export const profileSession = (profile: string, downloads: DownloadIo): Session => {
    const ses = electronSession.fromPartition(partitionOf(profile));

    if (!locked.has(ses)) {
        locked.add(ses);
        lockDown(ses, profile, downloads);
    }

    return ses;
};
