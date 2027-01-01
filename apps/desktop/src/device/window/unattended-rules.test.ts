import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { rulesShown, switchRule, whyThingsWait } from "./unattended-rules";

const CONSENT = { agentKey: "claude", folderId: "f1", folderLabel: "neore", folderPath: "/work" };
/** What the core says of each agent (`request_rules.rs#Unavailable::of`), so that nothing here stands for a text the window never shows. */
const PULL_REQUEST = "Neore cannot tell yet which run such a call belongs to, so each one waits for you.";
const NONE = { changeFiles: null, readPullRequest: PULL_REQUEST, runCommands: "This agent runs commands outside Neore's sandbox, so each one waits for you." };
const OF_NEORE = { ...NONE, runCommands: "The sandbox does not keep its commands in the worktree tightly enough yet, so each one waits for you." };
const OF_CODEX = { ...NONE, changeFiles: "Codex names the files of a change and not what becomes of them, so each change waits for you." };
const OF_UNKNOWN = { ...NONE, changeFiles: "Neore learns how this agent asks once it has started. Choose “Check version” first." };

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
    it("wait for the reasons the core gives", () => {
        const core = readFileSync(new URL("../../../../../packages/device-core/src/request_rules.rs", import.meta.url), "utf8");
        const reasons = [NONE, OF_NEORE, OF_CODEX, OF_UNKNOWN].flatMap((of) => Object.values(of));

        for (const reason of reasons) {
            expect(core).toContain(reason === null ? "Some(Agent::ClaudeCode | Agent::Neore) => None" : `"${reason}"`);
        }
    });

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
        expect(shownOf(ON, { unavailable: OF_CODEX })).toEqual({ rows: [], waits: "Everything Claude asks waits for you." });
        expect(shownOf(ON, { isKnown: false, unavailable: OF_UNKNOWN })).toEqual({ rows: [], waits: expect.stringContaining("Check version") });
    });

    it("show one that is on and answers nothing any more, so that it can go off", () => {
        const { rows } = shownOf({ ...ON, unattendedRules: { changeFiles: false, readPullRequest: false, runCommands: true } });

        expect(rows.map(({ isOn, reason, rule }) => [rule, isOn, reason])).toEqual([
            ["changeFiles", false, undefined],
            ["runCommands", true, NONE.runCommands],
        ]);
    });

    it("say why the rest waits in the words of the core, each reason once", () => {
        expect(
            whyThingsWait([
                { agentLabel: "Claude", isKnown: true, unavailable: NONE },
                { agentLabel: "Codex", isKnown: true, unavailable: OF_CODEX },
                { agentLabel: "Neore", isKnown: true, unavailable: OF_NEORE },
                { agentLabel: "New", isKnown: false, unavailable: OF_UNKNOWN },
                { agentLabel: "Unread", isKnown: true, unavailable: undefined },
            ]),
        ).toEqual([
            `Changing files (Codex): ${OF_CODEX.changeFiles}`,
            `Running commands (Claude, Codex): ${NONE.runCommands}`,
            `Running commands (Neore): ${OF_NEORE.runCommands}`,
            `Reading the linked pull request (Claude, Codex, Neore): ${PULL_REQUEST}`,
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
