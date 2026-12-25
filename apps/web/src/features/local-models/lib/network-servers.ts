/**
 * Model servers on the person's network. The browser cannot reach them (the page may call this computer only), so the Neore app
 * on this computer does: it offers each one under its own loopback address, `http://127.0.0.1:<port>/s/<server>/v1`. To the rest
 * of this feature that is a local endpoint like any other. Only the port can change, when another program took it meanwhile.
 */
import { readNativeInferenceServers } from "@/lib/native/device-bridge";

import type { FoundServer } from "./find-local-servers";

const SERVER_PATH = /^\/s\/[\da-f-]{36}\/v1$/u;

const pathOf = (baseUrl: string): string | undefined => {
    try {
        const { pathname } = new URL(baseUrl);

        return SERVER_PATH.test(pathname) ? pathname : undefined;
    } catch {
        return undefined;
    }
};

export const isNetworkServer = (baseUrl: string): boolean => pathOf(baseUrl) !== undefined;

/** The address of a saved network server as the app offers it now. Any other address, and one the app does not answer for, comes back as it is. */
export const currentBaseUrl = (baseUrl: string, origin: string | undefined): string => {
    const path = pathOf(baseUrl);

    return path === undefined || origin === undefined ? baseUrl : `${origin}${path}`;
};

/** The address the app answers at right now, or `undefined` when it offers no servers here. Never the saved one. */
export const liveBaseUrl = async (baseUrl: string): Promise<string | undefined> => {
    const offered = await readNativeInferenceServers().catch(() => undefined);

    return offered && currentBaseUrl(baseUrl, offered.origin);
};

/** What tells two saved addresses apart: `localhost` and `127.0.0.1` are one computer, and a network server is its path, whatever the port. */
export const endpointKey = (baseUrl: string): string => pathOf(baseUrl) ?? baseUrl.replace("//127.0.0.1", "//localhost");

/** The servers the app offers, as search results. Empty outside the desktop app and while the person offers none. */
export const offeredNetworkServers = async (): Promise<FoundServer[]> => {
    const offered = await readNativeInferenceServers().catch(() => undefined);

    return (offered?.servers ?? []).map(({ id, models, name }) => {
        return { baseUrl: `${String(offered?.origin)}/s/${id}/v1`, models, name };
    });
};

/** The app's address for work behind a chat (a title, a commit text): on a busy server it waits until the chats have been answered. */
export const backgroundBaseUrl = (baseUrl: string): string => (isNetworkServer(baseUrl) ? baseUrl.replace("/s/", "/b/") : baseUrl);
