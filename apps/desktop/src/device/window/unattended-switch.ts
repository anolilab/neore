/** The switch "May be started without me" of one approved agent in one folder: what the person is asked, and what happens to the runs at work when it goes off. */
import type { DeviceWindowApi } from "./api";

const question = (agentLabel: string, folderLabel: string): string =>
    `Let schedules, webhooks and pull request watches of yours start ${agentLabel} in “${folderLabel}” while you are away? What it asks waits for you in this window. `
    + "What the agent's own settings allow, it does without asking, and Neore cannot see those rules.";

const stopQuestion = (count: number, agentLabel: string, folderLabel: string): string =>
    (count === 1
        ? `One run that started without you is still at work or waits: ${agentLabel} in “${folderLabel}”. Stop it now?`
        : `${String(count)} runs that started without you are still at work or wait: ${agentLabel} in “${folderLabel}”. Stop them now?`);

export interface UnattendedPair {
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
        const { pairingEpoch } = await device.settingsGet();

        if (await device.confirm(question(agentLabel, folderLabel))) {
            await device.settingsUpdate({ expectPairingEpoch: pairingEpoch, unattended: { agentKey, allowed: true, folderId } });
        }

        return;
    }

    await device.settingsUpdate({ unattended: { agentKey, allowed: false, folderId } });

    const count = await device.unattendedWork(agentKey, folderId);

    if (count > 0 && (await device.confirm(stopQuestion(count, agentLabel, folderLabel)))) {
        await device.stopUnattendedWork(agentKey, folderId);
    }
};
