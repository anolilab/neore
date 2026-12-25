/**
 * What this browser keeps of itself as an agent's browser: its pairing, whether it is on, and the sites the person allowed. In `storage.local`, so it never
 * leaves this browser profile. The browser's own host permission is the last word on a site: one taken away there is not allowed, whatever is kept here.
 */
import { isRecord } from "./is-record";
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

// One host by its name, not every site.
const ONE_SITE = /^https:\/\/[^*/]+\/\*$/u;

const EMPTY: AgentBrowserState = { sites: {} };

/** Read strictly: anything of another shape is no pairing and no site, never one. */
const parse = (stored: unknown): AgentBrowserState => {
    if (!isRecord(stored)) {
        return EMPTY;
    }

    const { pairing, paused, sites } = stored;
    const kept: AgentBrowserState["sites"] = {};

    const entries = isRecord(sites) ? Object.entries(sites) : [];

    for (const [host, mode] of entries) {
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

/** One value of the storage. */
const read = async (key: string): Promise<unknown> => {
    const stored = await chrome.storage.local.get(key);

    return stored[key];
};

export const readState = async (): Promise<AgentBrowserState> => parse(await read(KEY));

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
    await change(({ paused: _before, ...state }) => (paused ? { ...state, paused } : state));
};

export const saveSite = async (host: string, mode: SiteMode): Promise<void> => {
    await change((state) => {
        return { ...state, sites: { ...state.sites, [host]: mode } };
    });
};

/** Takes a site back, with the browser's permission for it. */
export const removeSite = async (host: string): Promise<void> => {
    await change((state) => {
        return { ...state, sites: Object.fromEntries(Object.entries(state.sites).filter(([kept]) => kept !== host)) };
    });
    await chrome.permissions.remove({ origins: [originPattern(host)] });
};

/** The single sites the browser lets this extension into beyond its own backend: only a question of ours asks for one. */
const grantedSites = async (): Promise<string[]> => {
    const own = new Set<string>(chrome.runtime.getManifest().host_permissions);

    const { origins = [] } = await chrome.permissions.getAll();

    return origins.filter((origin) => ONE_SITE.test(origin) && !own.has(origin));
};

/** Gives back what the browser granted for a site that is not kept here: its question was over before the browser's own was answered. */
export const releaseUnused = async (): Promise<void> => {
    const { sites } = await readState();
    const kept = new Set(Object.keys(sites).map((host) => originPattern(host)));
    const granted = await grantedSites();
    const origins = granted.filter((origin) => !kept.has(origin));

    if (origins.length > 0) {
        await chrome.permissions.remove({ origins });
    }
};

/** Forgets everything: the pairing and every site, with the browser's permission for each. The storage goes first, so a failed removal leaves no site allowed. */
export const forgetAll = async (): Promise<void> => {
    await navigator.locks.request(KEY, async () => {
        await chrome.storage.local.remove(KEY);
    });

    try {
        await releaseUnused();
    } catch {
        // Without its entry here a site is not allowed, whatever the browser still grants: a sign-out must not fail for it.
    }
};

/** A row of this browser on the backend that nobody could remove there: its account's session was over. An id only. */
const LEFT_KEY = "neore.agentBrowserLeft";

export const saveLeft = async (left: { deviceId: string; userId: string } | undefined): Promise<void> => {
    await (left === undefined ? chrome.storage.local.remove(LEFT_KEY) : chrome.storage.local.set({ [LEFT_KEY]: left }));
};

export const readLeft = async (): Promise<{ deviceId: string; userId: string } | undefined> => {
    const left = await read(LEFT_KEY);

    return isRecord(left) && typeof left.deviceId === "string" && typeof left.userId === "string"
        ? { deviceId: left.deviceId, userId: left.userId }
        : undefined;
};

/** How the site is allowed now, or `undefined`. */
export const modeOf = async (host: string): Promise<SiteMode | undefined> => {
    const { sites } = await readState();
    const mode = sites[host];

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
