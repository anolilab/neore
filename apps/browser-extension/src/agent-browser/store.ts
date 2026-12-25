/**
 * What this browser keeps of itself as an agent's browser: its pairing, whether it is on, and the sites the person allowed. In `storage.local`, so it never
 * leaves this browser profile. The browser's own host permission is the last word on a site: one taken away there is not allowed, whatever is kept here.
 */
import { originPattern, siteOf } from "./sites";

const KEY = "neore.agentBrowser";

/** `ask`: every opening and reading asks. `read`: they do not, unless the chat has read text the person did not write. Acting always asks. */
export type SiteMode = "ask" | "read";

export interface AgentBrowserState {
    /** The pairing: the device row's id, its secret, and whose account it is. */
    pairing?: { deviceId: string; secret: string; userId: string };
    /** Stopped by the person: paired still, and offline until they resume it. */
    paused?: boolean;
    sites: Record<string, SiteMode>;
}

const EMPTY: AgentBrowserState = { sites: {} };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Read strictly: anything of another shape is no pairing and no site, never one. */
const parse = (stored: unknown): AgentBrowserState => {
    if (!isRecord(stored)) {
        return EMPTY;
    }

    const { paused, pairing, sites } = stored;
    const kept: AgentBrowserState["sites"] = {};

    for (const [host, mode] of Object.entries(isRecord(sites) ? sites : {})) {
        if ((mode === "ask" || mode === "read") && "host" in siteOf(`https://${host}/`)) {
            kept[host] = mode;
        }
    }

    return {
        sites: kept,
        ...(paused === true && { paused }),
        ...(isRecord(pairing) &&
            typeof pairing.deviceId === "string" &&
            typeof pairing.secret === "string" &&
            typeof pairing.userId === "string" && { pairing: { deviceId: pairing.deviceId, secret: pairing.secret, userId: pairing.userId } }),
    };
};

export const readState = async (): Promise<AgentBrowserState> => parse((await chrome.storage.local.get(KEY))[KEY]);

/** Two panels can be open: a change reads what the other wrote. */
const change = async (update: (state: AgentBrowserState) => AgentBrowserState): Promise<void> => {
    await navigator.locks.request(KEY, async () => {
        await chrome.storage.local.set({ [KEY]: update(await readState()) });
    });
};

export const savePairing = async (pairing: NonNullable<AgentBrowserState["pairing"]>): Promise<void> => {
    await change((state) => {
        return { ...state, pairing };
    });
};

export const setPaused = async (paused: boolean): Promise<void> => {
    await change(({ paused: _before, ...state }) => {
        return paused ? { ...state, paused } : state;
    });
};

export const saveSite = async (host: string, mode: SiteMode): Promise<void> => {
    await change((state) => {
        return { ...state, sites: { ...state.sites, [host]: mode } };
    });
};

/** Takes a site back, with the browser's permission for it. */
export const removeSite = async (host: string): Promise<void> => {
    await change((state) => {
        const { [host]: _removed, ...sites } = state.sites;

        return { ...state, sites };
    });
    await chrome.permissions.remove({ origins: [originPattern(host)] });
};

/** Forgets everything: the pairing and every site, with the browser's permission for each. The storage goes first, so a failed removal leaves no site allowed. */
export const forgetAll = async (): Promise<void> => {
    let hosts: string[] = [];

    await navigator.locks.request(KEY, async () => {
        hosts = Object.keys((await readState()).sites);
        await chrome.storage.local.remove(KEY);
    });

    if (hosts.length > 0) {
        try {
            await chrome.permissions.remove({ origins: hosts.map((host) => originPattern(host)) });
        } catch {
            // Without its entry here a site is not allowed, whatever the browser still grants: a sign-out must not fail for it.
        }
    }
};

/** How the site is allowed now, or `undefined`. */
export const modeOf = async (host: string): Promise<SiteMode | undefined> => {
    const mode = (await readState()).sites[host];

    return mode !== undefined && (await chrome.permissions.contains({ origins: [originPattern(host)] })) ? mode : undefined;
};

/** Tells `listener` of every change, also one another panel made. */
export const onStateChanged = (listener: () => void): (() => void) => {
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
        if (area === "local" && Object.hasOwn(changes, KEY)) {
            listener();
        }
    };

    chrome.storage.onChanged.addListener(changed);

    return () => {
        chrome.storage.onChanged.removeListener(changed);
    };
};
