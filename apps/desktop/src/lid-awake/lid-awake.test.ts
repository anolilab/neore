import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LidPlatform } from "./lid-awake";
import { LID_LIMIT_MS, LID_LINGER_MS, LidAwake } from "./lid-awake";

const setup = (platform: Partial<LidPlatform> = {}) => {
    const held: boolean[] = [];
    let mains = true;
    const fake = {
        arm: vi.fn(async () => {}),
        disarm: vi.fn(),
        hold: vi.fn((wanted: boolean) => {
            held.push(wanted);

            return undefined;
        }),
        ...platform,
    };
    const lid = new LidAwake(
        fake,
        () => mains,
        () => {},
    );

    return {
        fake,
        held,
        lid,
        setMains: (value: boolean) => {
            mains = value;
        },
    };
};

describe(LidAwake, () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("is off until switched on, and asks nothing of the system for a run", () => {
        const { fake, lid } = setup();

        lid.report(true);

        expect(lid.view().isOn).toBe(false);
        expect(fake.arm).not.toHaveBeenCalled();
        expect(fake.hold).not.toHaveBeenCalled();
    });

    it("holds only while a run is in progress", async () => {
        const { held, lid } = setup();

        await lid.set(true);

        expect(lid.view().isHolding).toBe(false);

        lid.report(true);

        expect(lid.view().isHolding).toBe(true);

        lid.report(false);
        await vi.advanceTimersByTimeAsync(LID_LINGER_MS);

        expect(lid.view().isHolding).toBe(false);
        expect(held.at(-1)).toBe(false);
    });

    it("stays a moment after the last run, so its end gets out, and through to a run that follows", async () => {
        const { held, lid } = setup();

        await lid.set(true);
        lid.report(true);
        lid.report(false);
        await vi.advanceTimersByTimeAsync(LID_LINGER_MS - 5000);

        expect(lid.view().isHolding).toBe(true);

        lid.report(true);
        await vi.advanceTimersByTimeAsync(LID_LINGER_MS);

        expect(held.slice(1)).not.toContain(false);
    });

    it("does not stay on the battery after a run", async () => {
        const { lid, setMains } = setup();

        await lid.set(true);
        lid.report(true);
        lid.report(false);
        setMains(false);
        await vi.advanceTimersByTimeAsync(5000);

        expect(lid.view().isHolding).toBe(false);
    });

    it("lets go when the laptop is unplugged, and takes it again on mains", async () => {
        const { lid, setMains } = setup();

        await lid.set(true);
        lid.report(true);
        setMains(false);
        await vi.advanceTimersByTimeAsync(5000);

        expect(lid.view().isHolding).toBe(false);

        setMains(true);
        await vi.advanceTimersByTimeAsync(5000);

        expect(lid.view().isHolding).toBe(true);
    });

    it("counts a power source it cannot read as the battery", async () => {
        const lid = new LidAwake(
            { arm: async () => {}, disarm: () => {}, hold: () => undefined },
            () => {
                throw new Error("no list");
            },
            () => {},
        );

        await lid.set(true);
        lid.report(true);

        expect(lid.view().isHolding).toBe(false);
    });

    it("turns itself off at the limit, whatever the runs did meanwhile", async () => {
        const { fake, lid } = setup();

        await lid.set(true);
        lid.report(true);
        await vi.advanceTimersByTimeAsync(LID_LIMIT_MS / 2);
        // A run that ends and another that starts do not move the limit.
        lid.report(false);
        lid.report(true);
        await vi.advanceTimersByTimeAsync(LID_LIMIT_MS / 2);

        expect(lid.view()).toStrictEqual({ isHolding: false, isOn: false, isSupported: true });
        expect(fake.disarm).toHaveBeenCalledTimes(1);
    });

    it("turns itself off at the limit although the clock was set back", async () => {
        const { lid } = setup();

        await lid.set(true);
        vi.setSystemTime(Date.now() - 24 * 60 * 60 * 1000);
        await vi.advanceTimersByTimeAsync(LID_LIMIT_MS);

        expect(lid.view().isOn).toBe(false);
    });

    it("stays off when the system refuses", async () => {
        const { lid } = setup({
            arm: async () => {
                throw new Error("not here");
            },
        });

        await expect(lid.set(true)).rejects.toThrow("not here");

        expect(lid.view().isOn).toBe(false);
    });

    it.each(["switched off", "quit"])("drops a switch-on that is still waiting for the system when %s", async (how) => {
        let accept: (() => void) | undefined;
        // This package's `lib` predates `Promise.withResolvers`.
        const prompt = new Promise<undefined>((resolve) => {
            accept = () => {
                resolve(undefined);
            };
        });
        const { fake, lid } = setup({
            arm: async () => {
                await prompt;
            },
        });

        const switching = lid.set(true);

        if (how === "quit") {
            lid.stop();
        } else {
            await lid.set(false);
        }

        accept?.();
        await switching;
        lid.report(true);

        expect(lid.view().isOn).toBe(false);
        expect(fake.hold).not.toHaveBeenCalled();
        // What the system had already prepared is let go of again.
        expect(fake.disarm).toHaveBeenCalled();
    });

    it("cannot be switched on after a quit, nor on a system without it", async () => {
        const { fake, lid } = setup();

        lid.stop();
        await lid.set(true);

        expect(fake.arm).not.toHaveBeenCalled();

        const none = new LidAwake(
            undefined,
            () => true,
            () => {},
        );

        expect(none.view().isSupported).toBe(false);
        await expect(none.set(true)).rejects.toThrow("cannot keep this computer working");
    });

    it("keeps a hold that fails out of the run, and says why", async () => {
        const { lid } = setup({
            hold: () => {
                throw new Error("disk full");
            },
        });

        await lid.set(true);

        expect(() => lid.report(true)).not.toThrow();
        expect(lid.view()).toMatchObject({ error: "disk full", isHolding: false });
    });
});
