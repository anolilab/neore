import { describe, expect, it, vi } from "vitest";

import { switchOthers, switchUnattended } from "./unattended-switch";

const PAIR = { agentKey: "claude", agentLabel: "Claude", folderId: "f1", folderLabel: "neore" };

const deviceWith = ({ answer = true, work = 0 }: { answer?: boolean; work?: number } = {}) => {
    return {
        confirm: vi.fn(async (_question: string) => answer),
        settingsGet: vi.fn(async () => ({ pairingEpoch: 4 }) as never),
        settingsUpdate: vi.fn(async (_update: Record<string, unknown>) => ({}) as never),
        stopUnattendedWork: vi.fn(async () => work),
        unattendedWork: vi.fn(async () => work),
    };
};

describe("May be started without me", () => {
    it("goes on after a yes, under the pairing read before the question", async () => {
        const device = deviceWith();

        await switchUnattended(device, PAIR, true);

        expect(device.confirm.mock.lastCall?.[0]).toContain("start Claude in “neore” while you are away");
        expect(device.settingsUpdate).toHaveBeenCalledExactlyOnceWith({ expectPairingEpoch: 4, unattended: { agentKey: "claude", allowed: true, folderId: "f1" } });
        expect(device.settingsGet.mock.invocationCallOrder[0]).toBeLessThan(device.confirm.mock.invocationCallOrder[0] ?? 0);
    });

    it("stays off after a no", async () => {
        const device = deviceWith({ answer: false });

        await switchUnattended(device, PAIR, true);
        expect(device.settingsUpdate).not.toHaveBeenCalled();
    });

    it("goes off without a question when nothing is at work", async () => {
        const device = deviceWith();

        await switchUnattended(device, PAIR, false);

        expect(device.settingsUpdate).toHaveBeenCalledExactlyOnceWith({ unattended: { agentKey: "claude", allowed: false, folderId: "f1" } });
        expect(device.confirm).not.toHaveBeenCalled();
        expect(device.stopUnattendedWork).not.toHaveBeenCalled();
    });

    it.each([true, false])("goes off first, and then asks what becomes of the runs at work (stop them: %s)", async (answer) => {
        const device = deviceWith({ answer, work: 2 });

        await switchUnattended(device, PAIR, false);

        expect(device.settingsUpdate.mock.invocationCallOrder[0]).toBeLessThan(device.confirm.mock.invocationCallOrder[0] ?? 0);
        expect(device.confirm.mock.lastCall?.[0]).toContain("2 runs that started without you");
        expect(device.stopUnattendedWork).toHaveBeenCalledTimes(answer ? 1 : 0);
    });
});

describe("Also by webhooks", () => {
    const UPDATE = { agentKey: "claude", allowed: true, folderId: "f1" };

    it("goes on after a yes that says what happens unasked, with whose text, and that no rule answers", async () => {
        const device = deviceWith();

        await switchOthers(device, PAIR, true);

        const question = device.confirm.mock.lastCall?.[0];

        expect(question).toContain("Whoever can send to such a webhook writes part of what the agent reads");
        expect(question).toContain("No rule you ticked answers in such a run");
        expect(question).toContain("happens unasked: its “allow” rules, its hooks, and a mode that skips its questions");
        expect(device.settingsUpdate).toHaveBeenCalledExactlyOnceWith({ expectPairingEpoch: 4, unattended: { ...UPDATE, fromOthers: true } });
    });

    it("stays off after a no, and goes off without a question", async () => {
        const declined = deviceWith({ answer: false });

        await switchOthers(declined, PAIR, true);
        expect(declined.settingsUpdate).not.toHaveBeenCalled();

        const device = deviceWith();

        await switchOthers(device, PAIR, false);
        expect(device.confirm).not.toHaveBeenCalled();
        expect(device.settingsUpdate).toHaveBeenCalledExactlyOnceWith({ expectPairingEpoch: 4, unattended: { ...UPDATE, fromOthers: false } });
    });
});
