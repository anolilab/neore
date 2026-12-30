import { describe, expect, it, vi } from "vitest";

import { rulesShown, switchRule, whyThingsWait } from "./unattended-rules";

const CONSENT = { agentKey: "claude", folderId: "f1", folderLabel: "neore", folderPath: "/work" };
const NONE = { changeFiles: null, readPullRequest: "not yet", runCommands: "outside the sandbox" };

const ON = { startsUnattended: "on-1" };

const shownOf = (consent: object, more: object = {}) =>
    rulesShown({ ...CONSENT, ...consent }, { agentLabel: "Claude", hasWorktrees: true, isKnown: true, unavailable: NONE, ...more });

const deviceWith = (answer: boolean) => {
    return {
        confirm: vi.fn(async (_question: string) => answer),
        settingsGet: vi.fn(async () => ({ pairingEpoch: 4 }) as never),
        settingsUpdate: vi.fn(async (_update: Record<string, unknown>) => ({}) as never),
    };
};

describe("the rules under May be started without me", () => {
    it("are there only while that is on: those the agent can have, and one line for the rest", () => {
        expect(shownOf({})).toEqual({ rows: [], waits: undefined });
        expect(shownOf(ON, { unavailable: undefined })).toEqual({ rows: [], waits: undefined });
        expect(shownOf(ON)).toEqual({
            rows: [{ isOn: false, label: "Change files without asking", reason: undefined, rule: "changeFiles" }],
            waits: "Always waits for you: running commands, reading the linked pull request.",
        });
        expect(shownOf(ON, { hasWorktrees: false }).rows[0]?.reason).toContain("Switch on Worktrees");
        expect(shownOf({ ...ON, unattendedRules: { changeFiles: true, readPullRequest: false, runCommands: false } }).rows[0]?.isOn).toBe(true);
    });

    it("are one line for an agent that can have none, and for one nobody knows yet", () => {
        const none = { ...NONE, changeFiles: "does not say what becomes of a file" };

        expect(shownOf(ON, { unavailable: none })).toEqual({ rows: [], waits: "Everything Claude asks waits for you." });
        expect(shownOf(ON, { isKnown: false, unavailable: none })).toEqual({ rows: [], waits: expect.stringContaining("Check version") });
    });

    it("show one that is on and answers nothing any more, so that it can go off", () => {
        const { rows } = shownOf({ ...ON, unattendedRules: { changeFiles: false, readPullRequest: false, runCommands: true } });

        expect(rows.map(({ isOn, reason, rule }) => [rule, isOn, reason])).toEqual([
            ["changeFiles", false, undefined],
            ["runCommands", true, "outside the sandbox"],
        ]);
    });

    it("say why the rest waits in the words of the core, each reason once", () => {
        const codex = { ...NONE, changeFiles: "names no change" };

        expect(
            whyThingsWait([
                { agentLabel: "Claude", isKnown: true, unavailable: NONE },
                { agentLabel: "Codex", isKnown: true, unavailable: codex },
                { agentLabel: "New", isKnown: false, unavailable: { ...codex, changeFiles: "check the version first" } },
                { agentLabel: "Unread", isKnown: true, unavailable: undefined },
            ]),
        ).toEqual([
            "Changing files (Codex): names no change",
            "Running commands (Claude, Codex): outside the sandbox",
            "Reading the linked pull request (Claude, Codex): not yet",
        ]);
        expect(whyThingsWait([])).toEqual([]);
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
