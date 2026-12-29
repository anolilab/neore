import { create } from "zustand";

import type { AccountIdentity } from "../thread/account-identity";

/** The most agents one message goes to (`MAX_FAN_OUT` in `backend/lunora/acp/remote.ts`): what the split view shows side by side. */
export const MAX_FAN_OUT = 3;
export const MIN_FAN_OUT = 2;

export interface FanOutAgent {
    agentKey: string;
    agentLabel: string;
}

/** Several coding agents of one folder on one computer, chosen for the new chat's message. */
export interface FanOutPick {
    /** Whose choice it is: another account signed in since has none. */
    account: AccountIdentity;
    agents: ReadonlyArray<FanOutAgent>;
    deviceId: string;
    deviceName: string;
    /** The project a computer limited to some projects starts them in. Unset: the new chat's own. */
    fixedProjectId?: string;
    folderId: string;
    folderLabel: string;
}

/** The ids one message is sent under, kept while an agent has yet to take it: pressed again unchanged, it is the same send, so no agent starts twice. */
interface FanOutAttempt {
    clientIds: Record<string, string>;
    fanOutId: string;
    key: string;
}

interface FanOutState {
    /** The agent that starts now, for the line above the message box. */
    active: { agentLabel: string; at: number; of: number } | undefined;
    attempt: FanOutAttempt | undefined;
    isPicking: boolean;
    pick: FanOutPick | undefined;
}

/** In memory only: a choice of agents is made for the message about to be sent, and does not come back with a reload. */
export const useFanOutStore = create<FanOutState>()(() => {
    return { active: undefined, attempt: undefined, isPicking: false, pick: undefined };
});

/** The ids to send `text` to the agents of `pick` under: those of the last try when nothing about it changed. */
export const attemptFor = (pick: FanOutPick, text: string, projectId: string | undefined): FanOutAttempt => {
    const key = JSON.stringify([pick.deviceId, pick.folderId, projectId, text]);
    const last = useFanOutStore.getState().attempt;
    const isSame = last?.key === key && pick.agents.every(({ agentKey }) => last.clientIds[agentKey] !== undefined);

    if (isSame) {
        return last;
    }

    const attempt = {
        clientIds: Object.fromEntries(pick.agents.map(({ agentKey }) => [agentKey, crypto.randomUUID()])),
        fanOutId: crypto.randomUUID(),
        key,
    };

    useFanOutStore.setState({ attempt });

    return attempt;
};
