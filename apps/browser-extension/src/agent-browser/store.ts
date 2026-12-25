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
    /** The newest try to pair this browser, until it is answered. Switching off ends it too. */
    attempt?: string;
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

    const { attempt, pairing, paused, sites } = stored;
    const kept: AgentBrowserState["sites"] = {};

    const entries = isRecord(sites) ? Object.entries(sites) : [];

    for (const [host, mode] of entries) {
        if ((mode === "ask" || mode === "read") && "host" in siteOf(`https://${host}/`)) {
            kept[host] = mode;
        }
    }

    return {
        sites: kept,
        ...(typeof attempt === "string" && { attempt }),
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

/** Starts a try to pair, and ends any other. */
export const beginPairing = async (): Promise<string> => {
    const attempt = crypto.randomUUID();

    await change((state) => {
        return { ...state, attempt };
    });

    return attempt;
};

/** Keeps what the backend answered to `attempt`. False when it is over by now: switched off, or tried again in another panel. */
export const savePairing = async (pairing: NonNullable<AgentBrowserState["pairing"]>, attempt: string): Promise<boolean> => {
    let isSaved = false;

    await change(({ attempt: current, ...state }) => {
        isSaved = current === attempt;

        return isSaved ? { ...state, pairing } : { ...state, ...(current !== undefined && { attempt: current }) };
    });

    return isSaved;
};

export const setPaused = async (paused: boolean): Promise<void> => {
    await change(({ paused: _before, ...state }) => (paused ? { ...state, paused } : state));
};

/** Allows a site for the pairing `deviceId`. False when that one is gone: what its person allowed must not reach the next one. */
export const saveSite = async (host: string, mode: SiteMode, deviceId: string): Promise<boolean> => {
    let isSaved = false;

    await change((state) => {
        isSaved = state.pairing?.deviceId === deviceId;

        return isSaved ? { ...state, sites: { ...state.sites, [host]: mode } } : state;
    });

    return isSaved;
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

/**
 * Forgets everything: the pairing and every site, with the browser's permission for each. The storage goes first, so a failed removal leaves no site allowed.
 * With `deviceId` only while that is still the pairing: another panel can have made a new one meanwhile. Returns the pairing that went.
 */
export const forgetAll = async (deviceId?: string): Promise<AgentBrowserState["pairing"]> => {
    let gone: AgentBrowserState["pairing"];

    await navigator.locks.request(KEY, async () => {
        const { pairing } = await readState();

        if (deviceId === undefined || pairing?.deviceId === deviceId) {
            await chrome.storage.local.remove(KEY);
            gone = pairing;
        }
    });

    try {
        await releaseUnused();
    } catch {
        // Without its entry here a site is not allowed, whatever the browser still grants: a sign-out must not fail for it.
    }

    return gone;
};

/** Rows of this browser on the backend that nobody could remove there: their account's session was over. Ids only. */
const LEFT_KEY = "neore.agentBrowserLeft";

/** An account has few devices, and a browser profile few accounts. */
const MAX_LEFT = 20;

interface LeftRow {
    deviceId: string;
    userId: string;
}

const isLeftRow = (value: unknown): value is LeftRow => isRecord(value) && typeof value.deviceId === "string" && typeof value.userId === "string";

export const readLeft = async (): Promise<LeftRow[]> => {
    const left = await read(LEFT_KEY);

    return Array.isArray(left) ? left.filter((row) => isLeftRow(row)) : [];
};

const changeLeft = async (update: (rows: LeftRow[]) => LeftRow[]): Promise<void> => {
    await navigator.locks.request(LEFT_KEY, async () => {
        await chrome.storage.local.set({ [LEFT_KEY]: update(await readLeft()).slice(-MAX_LEFT) });
    });
};

export const addLeft = async ({ deviceId, userId }: LeftRow): Promise<void> => {
    await changeLeft((rows) => [...rows.filter((row) => row.deviceId !== deviceId), { deviceId, userId }]);
};

export const dropLeft = async (deviceId: string): Promise<void> => {
    await changeLeft((rows) => rows.filter((row) => row.deviceId !== deviceId));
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
