/** What the extension keeps of an agent's browser. The browser's storage and its permissions are stand-ins. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { addLeft, beginPairing, dropLeft, forgetAll, modeOf, readLeft, readState, releaseUnused, removeSite, savePairing, saveSite, setPaused } from "./store";

// eslint-disable-next-line no-restricted-syntax -- the addresses of the build, which are read from its environment on import
vi.mock("@/lib/env", () => {
    return { APP_URL: "https://app.chat.example", LLM_GATEWAY_URL: "", LUNORA_URL: "" };
});

const KEY = "neore.agentBrowser";
const PAIRING = { deviceId: "d1", secret: "s", userId: "u1" };

/** What the storage holds is anything until it was read. */
type Stored = Partial<Record<string, string | { pairing?: { deviceId?: string }; paused?: boolean | string; sites?: Partial<Record<string, string>> }>>;

let stored: Stored;
let granted: Set<string>;

beforeEach(() => {
    stored = {};
    granted = new Set();
    vi.stubGlobal("chrome", {
        permissions: {
            contains: async ({ origins }: { origins: string[] }) => origins.every((origin) => granted.has(origin)),
            getAll: async () => {
                return { origins: ["https://*/*", "https://backend.example/*", ...granted] };
            },
            remove: async ({ origins }: { origins: string[] }) => {
                for (const origin of origins) {
                    granted.delete(origin);
                }

                return true;
            },
        },
        runtime: {
            getManifest: () => {
                return { host_permissions: ["https://backend.example/*"] };
            },
        },
        storage: {
            local: {
                get: async (key: string) => {
                    return { [key]: stored[key] };
                },
                remove: async (key: string) => {
                    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- the storage's own removal
                    delete stored[key];
                },
                set: async (values: Stored) => {
                    Object.assign(stored, values);
                },
            },
        },
    });
    vi.stubGlobal("navigator", { locks: { request: async (_name: string, work: () => Promise<unknown>) => await work() } });
});

const pairAs = async (pairing: typeof PAIRING): Promise<boolean> => await savePairing(pairing, await beginPairing());

describe("the sites agents may use", () => {
    it("count only while the browser itself still grants them", async () => {
        granted.add("https://mail.example/*");
        await pairAs(PAIRING);
        await saveSite("mail.example", "read", "d1");
        await expect(modeOf("mail.example")).resolves.toBe("read");
        await expect(modeOf("other.example")).resolves.toBeUndefined();

        // Taken away in the browser's own settings.
        granted.clear();
        await expect(modeOf("mail.example")).resolves.toBeUndefined();
    });

    it("are never one of the sites no agent may use, or anything else that was put into the storage", async () => {
        stored[KEY] = {
            pairing: { deviceId: "d1" },
            paused: "yes",
            sites: { "": "read", "app.chat.example": "read", "mail.example": "always", "ok.example": "ask" },
        };

        await expect(readState()).resolves.toEqual({ sites: { "ok.example": "ask" } });
    });

    it("give back what the browser granted for a question that was over by then", async () => {
        granted.add("https://mail.example/*").add("https://late.example/*");
        await pairAs(PAIRING);
        await saveSite("mail.example", "ask", "d1");

        await releaseUnused();
        expect([...granted]).toEqual(["https://mail.example/*"]);
    });

    it("are kept for the pairing they were allowed under, and never reach the next one", async () => {
        await pairAs(PAIRING);
        await forgetAll();
        await expect(saveSite("mail.example", "read", "d1")).resolves.toBe(false);

        await pairAs({ ...PAIRING, deviceId: "d2" });
        await expect(saveSite("mail.example", "read", "d1")).resolves.toBe(false);
        await expect(readState()).resolves.toMatchObject({ sites: {} });
    });

    it("go with the browser's permission, one at a time or all with the pairing", async () => {
        granted = new Set(["https://a.example/*", "https://b.example/*"]);
        await pairAs(PAIRING);
        await saveSite("a.example", "read", "d1");
        await saveSite("b.example", "ask", "d1");

        await removeSite("a.example");
        expect([...granted]).toEqual(["https://b.example/*"]);

        await setPaused(true);
        await expect(readState()).resolves.toEqual({ pairing: PAIRING, paused: true, sites: { "b.example": "ask" } });
        await setPaused(false);
        await expect(readState()).resolves.toEqual({ pairing: PAIRING, sites: { "b.example": "ask" } });

        await forgetAll();
        expect([...granted]).toEqual([]);
        await expect(readState()).resolves.toEqual({ sites: {} });
    });
});

describe("the pairing", () => {
    it("is kept only for the newest try, and for none once it was switched off", async () => {
        const first = await beginPairing();
        const second = await beginPairing();

        await expect(savePairing(PAIRING, first)).resolves.toBe(false);
        await expect(savePairing(PAIRING, second)).resolves.toBe(true);
        await expect(readState()).resolves.toEqual({ pairing: PAIRING, sites: {} });

        const third = await beginPairing();

        await forgetAll();
        await expect(savePairing(PAIRING, third)).resolves.toBe(false);
        await expect(readState()).resolves.toEqual({ sites: {} });
    });

    it("is forgotten only while it is the one that was meant", async () => {
        await pairAs({ ...PAIRING, deviceId: "d2" });

        await expect(forgetAll("d1")).resolves.toBeUndefined();
        await expect(readState()).resolves.toMatchObject({ pairing: { deviceId: "d2" } });
        await expect(forgetAll("d2")).resolves.toMatchObject({ deviceId: "d2" });
        await expect(readState()).resolves.toEqual({ sites: {} });
    });

    it("leaves a note for each row the backend still has, until that one is removed", async () => {
        await addLeft(PAIRING);
        await addLeft({ deviceId: "d2", userId: "u2" });
        await addLeft(PAIRING);
        expect(JSON.stringify(stored)).not.toContain("secret");

        await dropLeft("d2");
        await expect(readLeft()).resolves.toEqual([{ deviceId: "d1", userId: "u1" }]);
    });
});
