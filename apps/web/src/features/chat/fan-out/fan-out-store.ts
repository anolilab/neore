import { create } from "zustand";

import { agentName } from "../host/agent-name";
import type { AccountIdentity } from "../thread/account-identity";

/** The most agents one message goes to (`MAX_FAN_OUT` in `backend/lunora/acp/remote.ts`): what the split view shows side by side. */
export const MAX_FAN_OUT = 3;
export const MIN_FAN_OUT = 2;

/** A model the agent reported on that computer, by its own ids. */
export interface FanOutModel {
    name: string;
    optionId: string;
    valueId: string;
}

/** One chat to start: an agent, on a model of its list or, without one, on its own. */
export interface FanOutAgent {
    agentKey: string;
    agentLabel: string;
    model?: FanOutModel;
}

/** What makes two choices the same one. Of an agent with no model it is the agent's key alone. */
export const fanOutKey = ({ agentKey, model }: FanOutAgent): string =>
    model === undefined ? agentKey : JSON.stringify([agentKey, model.optionId, model.valueId]);

export const fanOutName = ({ agentLabel, model }: FanOutAgent): string => agentName(agentLabel, model?.name);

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
    /** The new chat's own project when the agents were chosen: once it is another one, `fixedProjectId` says nothing any more. */
    newChatProjectId?: string;
}

/** The ids one message is sent under, kept while an agent has yet to take it: pressed again unchanged, it is the same send, so no agent starts twice. */
interface FanOutAttempt {
    /** By agent and model ({@link fanOutKey}), for those not known to have the message: one that has it is started anew when it is chosen again. */
    clientIds: Record<string, string>;
    fanOutId: string;
    key: string;
}

interface FanOutState {
    /** The agent that starts now, for the line above the message box. */
    active: { agentLabel: string; at: number; of: number } | undefined;
    attempt: FanOutAttempt | undefined;
    /** A text from outside the page (the desktop app's Quick Composer, a message held for sign-in) that sends itself: while it stands untouched, it goes to the cloud. */
    cloudText: string | undefined;
    isPicking: boolean;
    pick: FanOutPick | undefined;
}

/** In memory only: a choice of agents is made for the message about to be sent, and does not come back with a reload. */
export const useFanOutStore = create<FanOutState>()(() => {
    return { active: undefined, attempt: undefined, cloudText: undefined, isPicking: false, pick: undefined };
});

/** Back to the cloud. The last try goes too: chosen again later, the agents get the message anew, also when it is the same one. */
export const dropFanOut = (): void => {
    useFanOutStore.setState({ attempt: undefined, pick: undefined });
};

/** The ids to send `text` to the agents of `pick` under. The same message keeps those of its last try, whatever agents were taken out or added since. */
export const attemptFor = ({ account, agents, deviceId, folderId }: FanOutPick, text: string, projectId: string | undefined): FanOutAttempt => {
    const key = JSON.stringify([account.userId, deviceId, folderId, projectId, text]);
    const { attempt: last } = useFanOutStore.getState();
    const known = last?.key === key ? last : { clientIds: {}, fanOutId: crypto.randomUUID(), key };
    const added = agents.map((agent) => fanOutKey(agent)).filter((agent) => !Object.hasOwn(known.clientIds, agent));
    const attempt = { ...known, clientIds: { ...known.clientIds, ...Object.fromEntries(added.map((agent) => [agent, crypto.randomUUID()])) } };

    useFanOutStore.setState({ attempt });

    return attempt;
};
