import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Session, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stateUnreadable } from "../state-file";
import { clearEveryProfile } from "./profiles";
import { NOT_SIGNED_OUT, SignOut } from "./sign-out";
import { siteAccess } from "./site-access";

const setUp = (isOwed = false) => {
    const disk = { isOwed };
    const clear = vi.fn(async () => {});
    const setOwed = vi.fn((owed: boolean) => {
        disk.isOwed = owed;
    });
    const signOut = new SignOut({ clear, isOwed: () => disk.isOwed, log: vi.fn(), setOwed });

    return { clear, disk, setOwed, signOut };
};

describe("the panel's sign-out", () => {
    it("is written down before anything is cleared and struck out after", async () => {
        const { clear, disk, signOut } = setUp();
        let owedWhileClearing = false;

        clear.mockImplementation(async () => {
            owedWhileClearing = disk.isOwed;
        });
        await signOut.run();

        expect(owedWhileClearing).toBe(true);
        expect(signOut.isOwed()).toBe(false);
        expect(disk.isOwed).toBe(false);
    });

    it("stays owed when it fails, says so in its own words, and is tried again before the panel opens", async () => {
        const { clear, disk, signOut } = setUp();

        clear.mockRejectedValueOnce(new Error("EACCES /Users/me/secret"));

        await expect(signOut.run()).rejects.toThrow(NOT_SIGNED_OUT);
        expect(disk.isOwed).toBe(true);

        clear.mockRejectedValueOnce(new Error("again"));

        await expect(signOut.settle()).rejects.toThrow(NOT_SIGNED_OUT);

        await signOut.settle();

        expect(clear).toHaveBeenCalledTimes(3);
        expect(signOut.isOwed()).toBe(false);
    });

    it("makes up for one the app did not live to finish", async () => {
        const { clear, signOut } = setUp(true);

        expect(signOut.isOwed()).toBe(true);

        await signOut.settle();
        await signOut.settle();

        expect(clear).toHaveBeenCalledTimes(1);
    });

    it("clears also when it could not be written down, and stays owed until it has", async () => {
        const { clear, setOwed, signOut } = setUp();

        setOwed.mockImplementation(() => {
            throw new Error("disk full");
        });

        await expect(signOut.run()).rejects.toThrow(NOT_SIGNED_OUT);
        expect(clear).toHaveBeenCalledTimes(1);
        expect(signOut.isOwed()).toBe(true);
    });

    it("says a file that could not be read is the reason, not a full disk", () => {
        const { setOwed, signOut } = setUp();

        setOwed.mockImplementation(() => {
            throw stateUnreadable("/data/browser.json");
        });

        expect(() => signOut.owe()).toThrow(/browser\.json could not be read.*Quit Neore/u);
        expect(() => signOut.owe()).not.toThrow(/disk full/u);
    });

    it("gives up on a clearing that hangs, and stays owed", async () => {
        vi.useFakeTimers();

        try {
            const { clear, signOut } = setUp();

            clear.mockImplementationOnce(async () => await new Promise<void>(() => {}));

            const result = expect(signOut.run()).rejects.toThrow(NOT_SIGNED_OUT);

            await vi.advanceTimersByTimeAsync(30_000);
            await result;

            expect(signOut.isOwed()).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("writes down one that is owed only in memory before an unpair, and does not take it back", async () => {
        const { clear, disk, setOwed, signOut } = setUp();

        setOwed.mockImplementationOnce(() => {
            throw new Error("disk full");
        });
        clear.mockRejectedValueOnce(new Error("locked"));

        await expect(signOut.run()).rejects.toThrow(NOT_SIGNED_OUT);
        expect(disk.isOwed).toBe(false);

        signOut.owe()();

        expect(disk.isOwed).toBe(true);
    });

    it("runs again for a pairing that ends while the last one is still being cleared", async () => {
        const { clear, signOut } = setUp();
        const gate = { finish: () => {} };

        clear.mockImplementationOnce(
            async () =>
                await new Promise<void>((resolve) => {
                    gate.finish = resolve;
                }),
        );

        const one = signOut.run();
        const two = signOut.run();

        await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
        gate.finish();
        await one;

        expect(signOut.isOwed()).toBe(true);

        await two;

        expect(clear).toHaveBeenCalledTimes(2);
        expect(signOut.isOwed()).toBe(false);
    });

    it("is taken back when the unpair does not happen, but not one that was owed before", () => {
        const fresh = setUp();

        fresh.signOut.owe()();

        expect(fresh.signOut.isOwed()).toBe(false);

        const before = setUp(true);

        before.signOut.owe()();

        expect(before.signOut.isOwed()).toBe(true);
    });
});

describe("emptying every profile", () => {
    let userData = "";

    beforeEach(() => {
        userData = mkdtempSync(path.join(tmpdir(), "neore-profiles-"));
    });

    afterEach(() => {
        vi.useRealTimers();
        rmSync(userData, { force: true, recursive: true });
    });

    const sessions = () => {
        const made = new Map<string, Record<string, ReturnType<typeof vi.fn>>>();
        const done: string[] = [];
        const sessionOf = (profile: string): Session => {
            const step = (name: string) =>
                vi.fn(async () => {
                    done.push(`${profile}:${name}`);
                });
            const ses = {
                clearAuthCache: step("auth"),
                clearCache: step("cache"),
                clearCodeCaches: step("code"),
                clearStorageData: step("storage"),
                closeAllConnections: step("connections"),
                cookies: { flushStore: step("flush") } as never,
            };

            made.set(profile, ses);

            return ses as unknown as Session;
        };

        return { done, made, sessionOf };
    };

    it("covers the person's, those on disk and those only known by name", async () => {
        for (const name of ["neore-browser-person", "neore-browser-agent-a1", "dictation"]) {
            mkdirSync(path.join(userData, "Partitions", name), { recursive: true });
        }

        const { done, made, sessionOf } = sessions();

        siteAccess.keepLogin("person", "https://a.example", "r", { password: "p", username: "u" });
        await clearEveryProfile({ known: ["agent-b2"], pages: () => [], sessionOf, userData });

        expect([...made].map(([profile]) => profile)).toEqual(["person", "agent-a1", "agent-b2"]);

        for (const profile of made.keys()) {
            expect(done).toContain(`${profile}:storage`);
            expect(done.at(-1)).toMatch(/:flush$/u);
        }

        expect(siteAccess.login("person", "https://a.example", "r")).toBeUndefined();
    });

    it("empties the others when one fails, and throws", async () => {
        const { done, sessionOf } = sessions();
        const failing = (profile: string): Session => {
            const ses = sessionOf(profile);

            if (profile === "person") {
                vi.mocked(ses.clearStorageData).mockRejectedValue(new Error("locked"));
            }

            return ses;
        };

        await expect(clearEveryProfile({ known: ["agent-b2"], pages: () => [], sessionOf: failing, userData })).rejects.toThrow("locked");
        expect(done).toContain("agent-b2:flush");
    });

    it("throws when the disk does not say which profiles there are", async () => {
        writeFileSync(path.join(userData, "Partitions"), "not a folder");

        await expect(clearEveryProfile({ known: [], pages: () => [], sessionOf: sessions().sessionOf, userData })).rejects.toThrow("ENOTDIR");
    });

    it("waits for the pages of a profile to end, and ends one that does not", async () => {
        vi.useFakeTimers();

        const { done, sessionOf } = sessions();
        const person = sessionOf("person");
        const page = (ses: Session, ends: boolean) => {
            const listeners: (() => void)[] = [];

            return {
                close: vi.fn(() => {
                    if (ends) {
                        for (const listener of listeners) {
                            listener();
                        }
                    }
                }),
                forcefullyCrashRenderer: vi.fn(() => {
                    done.push("crashed");

                    for (const listener of listeners) {
                        listener();
                    }
                }),
                once: (_event: string, listener: () => void) => {
                    listeners.push(listener);
                },
                session: ses,
            };
        };
        const quick = page(person, true);
        const stuck = page(person, false);
        const site = page(sessionOf("person"), true);
        const cleared = clearEveryProfile({
            known: [],
            pages: () => [quick, stuck, site] as unknown as WebContents[],
            sessionOf: () => person,
            userData,
        });

        await vi.advanceTimersByTimeAsync(1000);

        expect(done).toEqual([]);

        await vi.advanceTimersByTimeAsync(1000);
        await cleared;

        expect(done[0]).toBe("crashed");
        expect(quick.close).toHaveBeenCalledTimes(1);
        expect(quick.forcefullyCrashRenderer).not.toHaveBeenCalled();
        // The site's own window is no profile's.
        expect(site.close).not.toHaveBeenCalled();
    });
});
