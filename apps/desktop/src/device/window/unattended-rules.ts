/** What stands under "May be started without me": what the person allows one approved agent in one folder in advance. The core judges each request by them. */
import type { AcpConsent, UnattendedRules } from "../../acp/types";
import type { UnavailableRules } from "../types";
import type { DeviceWindowApi } from "./api";
import { confirmThenUpdate } from "./confirm-then-update";

/** How the window words each rule: its box, what the person is asked before it goes on, and what waits where the agent cannot have it. */
const RULES: Readonly<Record<keyof UnattendedRules, { label: string; question: (agentLabel: string, folderLabel: string) => string; waits: string }>> = {
    changeFiles: {
        label: "Change files without asking",
        question: (agentLabel, folderLabel) =>
            `Let ${agentLabel} change files in “${folderLabel}” without asking, in a chat that a run starts without you? Only while it works on that run's message, only in the chat's own worktree, and only `
            + "files git shows you as changed. Settings, keys, hooks and other files that act by themselves still wait for you, and so does every command the agent asks about (some it runs unasked). "
            + "Scripts, build files and tests can be changed too: look at the changes before you build or run anything there.",
        waits: "changing files",
    },
    readPullRequest: {
        label: "Read the linked pull request without asking",
        question: (agentLabel, folderLabel) =>
            `Let ${agentLabel} read the pull request linked to its chat without asking, in a chat that a run starts without you in “${folderLabel}”? Others may have written in it.`,
        waits: "reading the linked pull request",
    },
    runCommands: {
        label: "Run commands without asking",
        question: (agentLabel, folderLabel) =>
            `Let ${agentLabel} run any command in “${folderLabel}” without asking, in a chat that a run starts without you? Only inside the sandbox, without network, and only while it works on that run's message.`,
        waits: "running commands",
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

interface RulesShown {
    rows: RuleRow[];
    /** What waits for the person whatever is ticked. Why stands once for all agents, in the help below them. */
    waits: string | undefined;
}

interface AgentFacts {
    agentLabel: string;
    hasWorktrees: boolean;
    /** The agent has started since the app did: until then nobody knows how it asks. */
    isKnown: boolean;
    /** Undefined until the core has said. */
    unavailable: UnavailableRules | undefined;
}

/** What one approval shows, nothing while the agent may not be started without the person: the rules its agent can have, and one that is on in any case, so that it can go off. */
export const rulesShown = (consent: AcpConsent, { agentLabel, hasWorktrees, isKnown, unavailable }: AgentFacts): RulesShown => {
    if (unavailable === undefined || consent.startsUnattended === undefined) {
        return { rows: [], waits: undefined };
    }

    const isOn = (rule: keyof UnattendedRules): boolean => consent.unattendedRules?.[rule] === true;
    const rows = ORDER.filter((rule) => unavailable[rule] === null || isOn(rule)).map((rule) => {
        return { isOn: isOn(rule), label: RULES[rule].label, reason: unavailable[rule] ?? (hasWorktrees ? undefined : NEEDS_WORKTREES), rule };
    });

    if (!isKnown) {
        // One that is on says it in its own row.
        return { rows, waits: rows.length > 0 ? undefined : "Choose “Check version” first: Neore then learns what this agent may do without asking." };
    }

    const waiting = ORDER.filter((rule) => unavailable[rule] !== null).map((rule) => RULES[rule].waits);

    if (waiting.length === ORDER.length) {
        return { rows, waits: `Everything ${agentLabel} asks waits for you.` };
    }

    return { rows, waits: waiting.length === 0 ? undefined : `Always waits for you: ${waiting.join(", ")}.` };
};

/** Why some things wait whatever is ticked: each reason of the core once, with what it is about and the agents it holds for. An agent nobody knows yet says so in its own row. */
export const whyThingsWait = (agents: ReadonlyArray<Pick<AgentFacts, "agentLabel" | "isKnown" | "unavailable">>): string[] => {
    const known = agents.filter(({ isKnown }) => isKnown);

    return ORDER.flatMap((rule) =>
        [...new Set(known.map(({ unavailable }) => unavailable?.[rule] ?? undefined))].flatMap((reason) => {
            const labels = known.filter(({ unavailable }) => unavailable?.[rule] === reason).map(({ agentLabel }) => agentLabel);

            const { waits } = RULES[rule];

            return reason === undefined ? [] : [`${waits.charAt(0).toUpperCase()}${waits.slice(1)} (${labels.join(", ")}): ${reason}`];
        }),
    );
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
