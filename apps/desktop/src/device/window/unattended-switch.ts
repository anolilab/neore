/** The switch "May be started without me", and the one for webhooks under it, of one approved agent in one folder: what the person is asked, and what happens to the runs at work when it goes off. */
import type { DeviceWindowApi } from "./api";
import { confirmThenUpdate } from "./confirm-then-update";

const question = (agentLabel: string, folderLabel: string): string =>
    `Let your tasks in Neore start ${agentLabel} in “${folderLabel}” while you are away? What it asks waits for you in this window, unless you tick a rule for it below. `
    + "Some commands run without asking: Claude Code runs some that only read, and Codex any that changes nothing and needs no network, which can read whatever your account can read. "
    + "What the agent's own settings allow, it also does without asking (a Codex “allow” rule with no sandbox), and Neore cannot see those rules.";

const stopQuestion = (count: number, agentLabel: string, folderLabel: string): string =>
    (count === 1
        ? `One run that started without you is still at work or waits: ${agentLabel} in “${folderLabel}”. Stop it now?`
        : `${String(count)} runs that started without you are still at work or wait: ${agentLabel} in “${folderLabel}”. Stop them now?`);

/** The name of the second switch, as the web and the docs call it too. */
export const OTHERS_SWITCH = "Also by webhooks, with text others wrote";

const othersQuestion = (agentLabel: string, folderLabel: string): string =>
    `Let your webhooks in Neore start ${agentLabel} in “${folderLabel}” while you are away? Whoever can send to such a webhook writes part of what the agent reads, and can try to make it do something else. `
    + "No rule you ticked answers in such a run: all it asks waits for you in this window. "
    + `But commands that only read can run without it, and what ${agentLabel}'s own settings allow happens unasked: its “allow” rules, its hooks, and a mode that skips its questions. Neore cannot see those. Look at them first.`;

interface UnattendedPair {
    agentKey: string;
    agentLabel: string;
    folderId: string;
    folderLabel: string;
}

/** Off asks nothing first: it stops what comes next, and what is at work already is then the person's to end. */
export const switchUnattended = async (
    device: Pick<DeviceWindowApi, "confirm" | "settingsGet" | "settingsUpdate" | "stopUnattendedWork" | "unattendedWork">,
    { agentKey, agentLabel, folderId, folderLabel }: UnattendedPair,
    on: boolean,
): Promise<void> => {
    if (on) {
        await confirmThenUpdate(device, question(agentLabel, folderLabel), { unattended: { agentKey, allowed: true, folderId } });

        return;
    }

    await device.settingsUpdate({ unattended: { agentKey, allowed: false, folderId } });

    const count = await device.unattendedWork(agentKey, folderId);

    if (count > 0 && (await device.confirm(stopQuestion(count, agentLabel, folderLabel)))) {
        await device.stopUnattendedWork(agentKey, folderId);
    }
};

/** The switch under it. Off ends what waits on the backend with the next call; a run that is at work is ended with the first switch or in its chat. */
export const switchOthers = async (
    device: Pick<DeviceWindowApi, "confirm" | "settingsGet" | "settingsUpdate">,
    { agentKey, agentLabel, folderId, folderLabel }: UnattendedPair,
    on: boolean,
): Promise<void> => {
    const unattended = { agentKey, allowed: true, folderId, fromOthers: on };

    if (on) {
        await confirmThenUpdate(device, othersQuestion(agentLabel, folderLabel), { unattended });

        return;
    }

    const { pairingEpoch } = await device.settingsGet();

    await device.settingsUpdate({ expectPairingEpoch: pairingEpoch, unattended });
};
