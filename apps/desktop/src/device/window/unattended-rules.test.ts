import { describe, expect, it, vi } from "vitest";

import { ruleRows, switchRule } from "./unattended-rules";

const CONSENT = { agentKey: "claude", folderId: "f1", folderLabel: "neore", folderPath: "/work" };
const NONE = { changeFiles: null, readPullRequest: "not yet", runCommands: "outside the sandbox" };

const ON = { startsUnattended: "on-1" };

const rowsOf = (consent: object, more: object = {}) => ruleRows({ ...CONSENT, ...consent }, { hasWorktrees: true, unavailable: NONE, ...more });

const deviceWith = (answer: boolean) => {
    return {
        confirm: vi.fn(async (_question: string) => answer),
        settingsGet: vi.fn(async () => ({ pairingEpoch: 4 }) as never),
        settingsUpdate: vi.fn(async (_update: Record<string, unknown>) => ({}) as never),
    };
};

describe("the rules under May be started without me", () => {
    it("are there only while that is on, each with why it cannot be ticked", () => {
        expect(rowsOf({})).toEqual([]);
        expect(rowsOf(ON, { unavailable: undefined })).toEqual([]);
        expect(rowsOf(ON).map(({ isOn, reason, rule }) => [rule, isOn, reason])).toEqual([
            ["changeFiles", false, undefined],
            ["runCommands", false, "outside the sandbox"],
            ["readPullRequest", false, "not yet"],
        ]);
        expect(rowsOf(ON, { hasWorktrees: false })[0]?.reason).toContain("Switch on Worktrees");
        expect(rowsOf({ ...ON, unattendedRules: { changeFiles: true, readPullRequest: false, runCommands: false } })[0]?.isOn).toBe(true);
    });

    it("go on after a yes that names what still waits, under the pairing read before the question", async () => {
        const device = deviceWith(true);

        await switchRule(device, { ...CONSENT, agentLabel: "Claude" }, "changeFiles", true);

        expect(device.confirm.mock.lastCall?.[0]).toContain("look at the changes before you build or run anything there");
        expect(device.settingsUpdate).toHaveBeenCalledExactlyOnceWith({
            expectPairingEpoch: 4,
            unattended: { agentKey: "claude", allowed: true, folderId: "f1", rules: { changeFiles: true, readPullRequest: false, runCommands: false } },
        });

        const declined = deviceWith(false);

        await switchRule(declined, { ...CONSENT, agentLabel: "Claude" }, "changeFiles", true);
        expect(declined.settingsUpdate).not.toHaveBeenCalled();
    });

    it("ask about the rule that is ticked", async () => {
        for (const [rule, words] of [["runCommands", "run any command"], ["readPullRequest", "read the pull request"]] as const) {
            const device = deviceWith(false);

            // eslint-disable-next-line no-await-in-loop -- one question after the other
            await switchRule(device, { ...CONSENT, agentLabel: "Claude" }, rule, true);
            expect(device.confirm.mock.lastCall?.[0]).toContain(words);
        }
    });

    it("go off without a question", async () => {
        const device = deviceWith(false);

        await switchRule(device, { ...CONSENT, agentLabel: "Claude", unattendedRules: { changeFiles: true, readPullRequest: false, runCommands: false } }, "changeFiles", false);

        expect(device.confirm).not.toHaveBeenCalled();
        expect(device.settingsUpdate).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ unattended: expect.objectContaining({ rules: { changeFiles: false, readPullRequest: false, runCommands: false } }) }),
        );
    });
});
