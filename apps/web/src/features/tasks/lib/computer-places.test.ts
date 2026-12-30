import { describe, expect, it } from "vitest";

import { computerKey, computerObstacle, computerPlacesOf } from "./computer-places";

const NOW = 1_000_000;
const PAIR = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };

type Devices = Parameters<typeof computerPlacesOf>[0];

const device = (offer: object = {}, more: object = {}): Devices =>
    [
        {
            _id: "d1",
            acpOffers: [{ ...PAIR, unattended: true, ...offer }],
            createdAt: 1,
            lastSeenAt: NOW,
            name: "Laptop",
            platform: "macos",
            toolNames: [],
            updateRequired: false,
            ...more,
        },
    ] as unknown as Devices;

describe(computerPlacesOf, () => {
    it.each<[string, object, object, string | undefined]>([
        ["is on", {}, {}, undefined],
        ["is on, on a computer that is off", {}, { lastSeenAt: 1 }, undefined],
        ["is on, in a folder that is full", { worktreesLeft: 0 }, {}, undefined],
        ["is off", { unattended: false }, {}, "switch_off"],
        ["is not known to the app there", { unattended: undefined }, {}, "outdated"],
        ["is on, of an app that is too old", {}, { updateRequired: true }, "outdated"],
        ["is on, on a computer kept to some projects", {}, { projectIds: [] }, "limited"],
        ["is on, in a folder without worktrees", { worktreeRefusal: "worktrees_off" }, {}, "worktrees_off"],
    ])("says what stands in the way where the switch %s", (_what, offer, more, refusal) => {
        const [place] = computerPlacesOf(device(offer, more), null, NOW);

        expect(place).toMatchObject({ agentLabel: "Claude Code", deviceName: "Laptop", folderLabel: "neore" });
        expect(place?.refusal).toBe(refusal);
    });

    it("knows no server, no browser and no machine without the app", () => {
        for (const transport of ["ssh", "extension", "headless"]) {
            expect(computerPlacesOf(device({}, { transport }), null, NOW)).toEqual([]);
        }
    });

    it("keeps the task's own in the list when it is there no more, once", () => {
        const saved = { ...PAIR, deviceId: "d1", deviceName: "Laptop" } as never;
        const gone = { ...PAIR, deviceId: "d2", deviceName: "Old laptop" };

        expect(computerPlacesOf(device(), saved, NOW)).toHaveLength(1);
        expect(computerPlacesOf(device(), gone as never, NOW)).toMatchObject([
            { refusal: undefined },
            { deviceName: "Old laptop", key: computerKey(gone), refusal: "gone" },
        ]);
    });
});

describe(computerObstacle, () => {
    const choice = { agentKey: "claude", deviceId: "d1", folderId: "f1" };
    const saved = { ...PAIR, deviceId: "d1", deviceName: "Laptop" } as never;
    const free = computerPlacesOf(device(), null, NOW);
    const off = computerPlacesOf(device({ unattended: false }), null, NOW);
    const oneOff = [...off, ...computerPlacesOf(device({ folderId: "f2" }), null, NOW)];

    it("is there when no place takes a task, or the chosen one takes none any more", () => {
        expect(computerObstacle([], undefined, null)).toBe("none_free");
        expect(computerObstacle(off, choice, null)).toBe("none_free");
        expect(computerObstacle(oneOff, choice, null)).toBe("chosen_refused");
    });

    it("is none where only a choice is missing, and none for the place the task already has", () => {
        expect(computerObstacle(free, undefined, null)).toBeUndefined();
        expect(computerObstacle(free, choice, null)).toBeUndefined();
        expect(computerObstacle(oneOff, undefined, null)).toBeUndefined();
        expect(computerObstacle(off, choice, saved)).toBeUndefined();
    });
});
