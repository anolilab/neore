import { describe, expect, it, vi } from "vitest";

import { createEarlyRead, createLaunchReads, EARLY_READ_MAX_AGE_MS } from "./early-reads";

const ALICE = { id: "alice" };
const BOB = { id: "bob" };

const held = <T>() => Promise.withResolvers<T>();

describe("createEarlyRead", () => {
    it("starts the read once and hands its result over instead of reading again", async () => {
        const read = vi.fn(async () => "early");
        const fallback = vi.fn(async () => "late");
        const early = createEarlyRead(read);

        early.start();
        early.start();

        expect(read).toHaveBeenCalledTimes(1);
        expect(await early.take(fallback)).toBe("early");
        expect(fallback).not.toHaveBeenCalled();
    });

    it("hands the same read over to a taker that arrives before it ends", async () => {
        const pending = held<string>();
        const early = createEarlyRead(() => pending.promise);

        early.start();

        const taken = early.take(async () => "late");

        pending.resolve("early");

        expect(await taken).toBe("early");
    });

    it("reads with the fallback when the early read failed", async () => {
        const early = createEarlyRead(async (): Promise<string> => {
            throw new Error("keychain busy");
        });

        early.start();

        expect(await early.take(async () => "late")).toBe("late");
    });

    it("reads with the fallback when the read throws before it returns a promise", async () => {
        const early = createEarlyRead<string>(() => {
            throw new Error("module not ready");
        });

        early.start();

        expect(await early.take(async () => "late")).toBe("late");
    });

    it("reads again when the early read is older than a launch's own wait, as in a process a push started long before the app was opened", async () => {
        let clock = 1000;
        const read = vi.fn(async () => "early");
        const early = createEarlyRead(read, () => clock);

        early.start();
        clock += EARLY_READ_MAX_AGE_MS + 1;

        expect(await early.take(async () => "late")).toBe("late");
    });

    it("keeps an early read that a slow start takes within that wait", async () => {
        let clock = 1000;
        const early = createEarlyRead(
            async () => "early",
            () => clock,
        );

        early.start();
        clock += EARLY_READ_MAX_AGE_MS;

        expect(await early.take(async () => "late")).toBe("early");
    });

    it("reads with the fallback when it was never started", async () => {
        const early = createEarlyRead(async () => "early");

        expect(await early.take(async () => "late")).toBe("late");
    });

    it("gives its result to one taker only, and starts nothing once taken", async () => {
        const read = vi.fn(async () => "early");
        const early = createEarlyRead(read);

        early.start();
        await early.take(async () => "late");

        expect(await early.take(async () => "later")).toBe("later");

        early.start();

        expect(read).toHaveBeenCalledTimes(1);
    });
});

describe("createLaunchReads", () => {
    const build = (overrides: Partial<Parameters<typeof createLaunchReads<typeof ALICE>>[0]> = {}) => {
        const bindCache = vi.fn(async (_userId: string) => {});
        const readUser = vi.fn(async () => ALICE as typeof ALICE | null);
        const readUserAgain = vi.fn(async () => BOB as typeof BOB | null);
        const dependencies = { bindCache, readUser, readUserAgain, ...overrides };

        return { ...dependencies, reads: createLaunchReads(dependencies) };
    };

    it("starts the reads at once and opens the copy only for the account the stored user names", async () => {
        const stored = held<typeof ALICE | null>();
        const { bindCache, reads, readUser } = build({ readUser: vi.fn(async () => await stored.promise) });

        reads.start();

        expect(readUser).toHaveBeenCalledTimes(1);
        expect(bindCache).not.toHaveBeenCalled();

        stored.resolve(ALICE);
        await vi.waitFor(() => expect(bindCache).toHaveBeenCalledWith("alice"));
    });

    it("opens nothing when nobody is signed in", async () => {
        const { bindCache, reads, readUser } = build({ readUser: vi.fn(async () => null) });

        reads.start();
        await reads.takeStoredUser();

        expect(readUser).toHaveBeenCalledTimes(1);
        expect(bindCache).not.toHaveBeenCalled();
    });

    it("hands the provider the user the early read found, with no second read", async () => {
        const { reads, readUserAgain } = build();

        reads.start();

        expect(await reads.takeStoredUser()).toBe(ALICE);
        expect(readUserAgain).not.toHaveBeenCalled();
    });

    it("never hands the first account's early read to a later one: sign-out, then sign-in as another person", async () => {
        const { reads, readUser, readUserAgain } = build();

        reads.start();
        await reads.takeStoredUser();
        // The launch's provider has taken it. Whoever signs in next reads the store itself.
        reads.start();

        expect(readUser).toHaveBeenCalledTimes(1);
        expect(await reads.takeStoredUser()).toBe(BOB);
        expect(readUserAgain).toHaveBeenCalledTimes(1);
    });

    it("falls back to the normal read when the early read fails, and still tries to open nothing", async () => {
        const { bindCache, reads, readUserAgain } = build({
            readUser: vi.fn(async (): Promise<typeof ALICE | null> => {
                throw new Error("keychain busy");
            }),
        });

        reads.start();

        expect(await reads.takeStoredUser()).toBe(BOB);
        expect(readUserAgain).toHaveBeenCalledTimes(1);
        expect(bindCache).not.toHaveBeenCalled();
    });

    it("lets a failed early open go: the provider's own bind is the fallback", async () => {
        const { bindCache, reads } = build({
            bindCache: vi.fn(async () => {
                throw new Error("disk full");
            }),
        });

        reads.start();

        await expect(reads.takeStoredUser()).resolves.toBe(ALICE);
        await vi.waitFor(() => expect(bindCache).toHaveBeenCalledTimes(1));
    });
});
