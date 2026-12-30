/** The three checkboxes under "May be started without me": what the person allows one approved agent in one folder in advance. The core judges each request by them. */
import type { AcpConsent, UnattendedRules } from "../../acp/types";
import type { UnavailableRules } from "../types";
import type { DeviceWindowApi } from "./api";
import { confirmThenUpdate } from "./confirm-then-update";

/** How the window words each rule: its box, and what the person is asked before it goes on. */
const RULES: Readonly<Record<keyof UnattendedRules, { label: string; question: (agentLabel: string, folderLabel: string) => string }>> = {
    changeFiles: {
        label: "Change files without asking",
        question: (agentLabel, folderLabel) =>
            `Let ${agentLabel} change files in “${folderLabel}” without asking, in a chat that a run starts without you? Only while it works on that run's message, only in the chat's own worktree, and only `
            + "files git shows you as changed. Settings, keys, hooks and other files that act by themselves still wait for you, and so does every command. "
            + "Scripts, build files and tests can be changed too: look at the changes before you build or run anything there.",
    },
    readPullRequest: {
        label: "Read the linked pull request without asking",
        question: (agentLabel, folderLabel) =>
            `Let ${agentLabel} read the pull request linked to its chat without asking, in a chat that a run starts without you in “${folderLabel}”? Others may have written in it.`,
    },
    runCommands: {
        label: "Run commands without asking",
        question: (agentLabel, folderLabel) =>
            `Let ${agentLabel} run any command in “${folderLabel}” without asking, in a chat that a run starts without you? Only inside the sandbox, without network, and only while it works on that run's message.`,
    },
};
const ORDER = ["changeFiles", "runCommands", "readPullRequest"] as const;

const NO_RULES: UnattendedRules = { changeFiles: false, readPullRequest: false, runCommands: false };
const NEEDS_WORKTREES = "Switch on Worktrees for this folder first: a rule answers only in a worktree of its own.";

interface RuleRow {
    isOn: boolean;
    label: string;
    /** Why it cannot be ticked. One that is on can always be switched off. */
    reason: string | undefined;
    rule: keyof UnattendedRules;
}

/** The rows of one approval, none while the agent may not be started without the person. `unavailable` is undefined until the core has said. */
export const ruleRows = (consent: AcpConsent, { hasWorktrees, unavailable }: { hasWorktrees: boolean; unavailable: UnavailableRules | undefined }): RuleRow[] => {
    if (unavailable === undefined || consent.startsUnattended === undefined) {
        return [];
    }

    return ORDER.map((rule) => {
        return {
            isOn: consent.unattendedRules?.[rule] === true,
            label: RULES[rule].label,
            reason: unavailable[rule] ?? (hasWorktrees ? undefined : NEEDS_WORKTREES),
            rule,
        };
    });
};

/** Ticks or clears one rule. Ticking it is a question first. */
export const switchRule = async (
    device: Pick<DeviceWindowApi, "confirm" | "settingsGet" | "settingsUpdate">,
    { agentKey, agentLabel, folderId, folderLabel, unattendedRules = NO_RULES }: AcpConsent & { agentLabel: string },
    rule: keyof UnattendedRules,
    on: boolean,
): Promise<void> => {
    const unattended = { agentKey, allowed: true, folderId, rules: { ...unattendedRules, [rule]: on } };

    if (on) {
        await confirmThenUpdate(device, RULES[rule].question(agentLabel, folderLabel), { unattended });

        return;
    }

    const { pairingEpoch } = await device.settingsGet();

    await device.settingsUpdate({ expectPairingEpoch: pairingEpoch, unattended });
};
