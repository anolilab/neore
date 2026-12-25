import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AskOutcome } from "./app-lock";
import { createAppLock, HAND_OFF_MS } from "./app-lock";
import { APP_LOCK_KEY, lockValue, parseLockValue } from "./lock-setting";

const MINUTE = 60_000;

const phone = { answers: [] as (AskOutcome | Error | Promise<AskOutcome>)[], asked: [] as string[], clock: 0, stored: new Map<string, string>() };

const lockOf = (getItem: (key: string) => Promise<string | null> = async (key) => phone.stored.get(key) ?? null) =>
    createAppLock({
        ask: async (reason) => {
            phone.asked.push(reason);

            const answer = phone.answers.shift() ?? "passed";

            if (answer instanceof Error) {
                throw answer;
            }

            return await answer;
        },
        now: () => phone.clock,
        store: {
            getItem,
            setItem: async (key, value) => {
                phone.stored.set(key, value);
            },
        },
    });

/** A lock that asks after `delay` minutes, unlocked once after its launch. */
const opened = async (delay: 0 | 1 | 5 = 5) => {
    phone.stored.set(APP_LOCK_KEY, lockValue({ delay, isOn: true }));

    const lock = lockOf();

    await lock.load();
    await lock.unlock();
    phone.asked = [];

    return lock;
};

/** The app is out of sight for `ms`. */
const leaveFor = async (lock: ReturnType<typeof lockOf>, ms: number) => {
    await lock.moved("inactive");
    await lock.moved("background");
    phone.clock += ms;
    await lock.moved("active");
};

describe(createAppLock, () => {
    beforeEach(() => {
        phone.answers = [];
        phone.asked = [];
        phone.clock = 1_000_000;
        phone.stored = new Map();
    });

    it("is off until it is chosen, and then neither asks nor covers", async () => {
        const lock = lockOf();

        expect(lock.get().status).toBe("loading");

        await lock.load();
        await leaveFor(lock, 60 * MINUTE);
        await lock.moved("inactive");

        expect(lock.get()).toMatchObject({ isCovered: false, status: "open" });
        expect(phone.asked).toStrictEqual([]);
    });

    it("is locked at every launch, and stays so for whoever is not recognized", async () => {
        phone.stored.set(APP_LOCK_KEY, "60");
        phone.answers = ["failed", new Error("no activity"), "passed"];

        const lock = lockOf();

        await lock.load();

        expect(lock.get().status).toBe("locked");

        await lock.unlock();
        await lock.unlock();

        expect(lock.get()).toMatchObject({ isAsking: false, status: "locked" });

        await lock.unlock();

        expect(lock.get().status).toBe("open");
    });

    it("counts a setting it cannot read as a lock", async () => {
        const lock = lockOf(async () => {
            throw new Error("keychain");
        });

        await lock.load();

        expect(lock.get()).toMatchObject({ setting: { delay: 0, isOn: true }, status: "locked" });
    });

    it("asks again after the chosen time out of sight, not before, and not for a look at the notifications", async () => {
        const lock = await opened(5);

        await leaveFor(lock, 5 * MINUTE - 1);
        await lock.moved("inactive");
        phone.clock += 60 * MINUTE;
        await lock.moved("active");

        expect(phone.asked).toStrictEqual([]);

        phone.answers = ["failed"];
        await leaveFor(lock, 5 * MINUTE);

        expect(phone.asked).toStrictEqual(["unlock"]);
        expect(lock.get().status).toBe("locked");
    });

    it("locks as the app leaves when it asks every time, so nothing shows on the return", async () => {
        const lock = await opened(0);

        await lock.moved("background");

        expect(lock.get()).toMatchObject({ isCovered: true, status: "locked" });

        await lock.moved("active");

        expect(phone.asked).toStrictEqual(["unlock"]);
        expect(lock.get()).toMatchObject({ isCovered: false, status: "open" });
    });

    it("does not ask again by itself when its own prompt, now closed, made the app inactive", async () => {
        const lock = await opened(5);
        const prompt = Promise.withResolvers<AskOutcome>();

        phone.answers = [prompt.promise];
        await lock.moved("background");
        phone.clock += 6 * MINUTE;

        const returning = lock.moved("active");

        await lock.moved("inactive");
        prompt.resolve("failed");
        await returning;
        await lock.moved("active");

        expect(phone.asked).toStrictEqual(["unlock"]);
        expect(lock.get().status).toBe("locked");
    });

    it("takes a clock that was set back for a long absence", async () => {
        const lock = await opened(5);

        phone.answers = ["failed"];
        await leaveFor(lock, -MINUTE);

        expect(lock.get().status).toBe("locked");
    });

    it("lets the camera or a picker take a while, and no longer", async () => {
        const lock = await opened(0);

        await lock.handOff(async () => await leaveFor(lock, HAND_OFF_MS - 1));

        expect(phone.asked).toStrictEqual([]);

        await lock.handOff(async () => await leaveFor(lock, HAND_OFF_MS));

        expect(phone.asked).toStrictEqual(["unlock"]);
    });

    it("does not take an Android phone's passcode screen for a leaving of the app", async () => {
        const lock = await opened(0);
        const passcode = Promise.withResolvers<AskOutcome>();

        phone.answers = [passcode.promise];
        await lock.moved("background");

        const returning = lock.moved("active");

        await lock.moved("background");
        phone.clock += 10 * MINUTE;
        passcode.resolve("passed");
        await returning;
        await lock.moved("active");

        expect(phone.asked).toStrictEqual(["unlock"]);
        expect(lock.get()).toMatchObject({ isCovered: false, status: "open" });
    });

    it("opens when the phone's own screen lock is gone, and cannot be turned on without one", async () => {
        const lock = await opened(5);

        phone.answers = ["noScreenLock"];
        await leaveFor(lock, 6 * MINUTE);

        expect(lock.get().status).toBe("open");

        phone.answers = ["noScreenLock", "noScreenLock"];

        await expect(lock.set({ delay: 1, isOn: true })).resolves.toBe("noScreenLock");
        await expect(lock.set({ delay: 0, isOn: false })).resolves.toBe("changed");
        expect(lock.get().setting?.isOn).toBe(false);
    });

    it("asks before any change of it, and changes nothing when it is not the owner", async () => {
        const lock = await opened(5);

        phone.answers = ["failed", "passed"];

        await expect(lock.set({ delay: 0, isOn: false })).resolves.toBe("failed");
        expect(phone.stored.get(APP_LOCK_KEY)).toBe("5");

        await expect(lock.set({ delay: 15, isOn: true })).resolves.toBe("changed");
        expect(phone.stored.get(APP_LOCK_KEY)).toBe("15");
        expect(phone.asked).toStrictEqual(["change", "change"]);
    });

    it("counts leaving the app with the setting's prompt up as an absence", async () => {
        const lock = await opened(5);
        const prompt = Promise.withResolvers<AskOutcome>();

        phone.answers = [prompt.promise, "failed"];

        const changing = lock.set({ delay: 60, isOn: true });

        await lock.moved("background");
        prompt.resolve("failed");
        await changing;

        expect(lock.get()).toMatchObject({ isCovered: true, status: "open" });

        phone.clock += 6 * MINUTE;
        await lock.moved("active");

        expect(lock.get().status).toBe("locked");
        expect(phone.asked).toStrictEqual(["change", "unlock"]);
    });

    it("holds what an alert's button asks for until the app is open", async () => {
        const lock = await opened(5);
        const done = vi.fn();

        await lock.untilOpen();
        await lock.moved("background");
        phone.clock += 6 * MINUTE;

        // The tap arrives before the app is reported to be in front.
        const waiting = (async () => {
            await lock.untilOpen();
            done();
        })();

        phone.answers = ["failed"];
        await lock.moved("active");

        expect(done).not.toHaveBeenCalled();

        await lock.unlock();
        await waiting;

        expect(done).toHaveBeenCalledOnce();
    });

    it("asks nothing once nobody is signed in", async () => {
        phone.stored.set(APP_LOCK_KEY, "0");

        const lock = lockOf();

        await lock.load();
        lock.open();

        expect(lock.get().status).toBe("open");
        expect(phone.asked).toStrictEqual([]);
    });
});

describe(parseLockValue, () => {
    it.each([
        [null, { delay: 0, isOn: false }],
        ["off", { delay: 0, isOn: false }],
        ["15", { delay: 15, isOn: true }],
        ["7", { delay: 0, isOn: true }],
        ["", { delay: 0, isOn: true }],
    ])("reads %j", (value, setting) => {
        expect(parseLockValue(value)).toStrictEqual(setting);
    });
});
