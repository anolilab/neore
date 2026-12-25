/**
 * The composer's inline sign-in for a coding agent the chat found signed out on its computer. The same flow as the Devices settings rows
 * (`AgentSignInAgent`), shown only to the owner of an unlocked chat (the composer renders it only for `signedOut: "sign_in"`) and only while the
 * relay is available for this computer and agent: the flag, the computer's own switch, a method the computer allows another device to start.
 *
 * The link and the agent's words come from the live `agentSignIns` row through `getAgentAuth` and live in component state (the query cache) only,
 * dropped with the attempt: nothing here writes them to a message, a draft, a title, a notification or storage.
 */
import type { SignInUnavailableReason } from "@neore/client-runtime";
import { isDeviceOnline, signInAvailability, signInRunningElsewhere } from "@neore/client-runtime";
import { skipToken } from "@tanstack/react-query";
import type { FC } from "react";

import useMinuteClock from "@/features/chat/thread-list/hooks/use-minute-clock";
import type { AgentView, Attempt } from "@/features/devices/components/agent-sign-in";
import { AGENT_SIGN_IN_FLAG, AgentSignInAgent, SignInUnavailableNote, useAgentAuth, useAgentSignInActions } from "@/features/devices/components/agent-sign-in";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

export interface HostSignInTarget {
    agentKey: string;
    deviceId: string;
    deviceName: string;
    /** When the start that found the agent signed out ended: a check older than this says nothing about it. */
    since: number;
}

export type HostSignInView =
    | { kind: "none" }
    | { kind: "signed_in" }
    | { kind: "unavailable"; reason: SignInUnavailableReason }
    | { agent: AgentView; attempt: Attempt | undefined; kind: "flow"; otherRunning: boolean };

const NONE: HostSignInView = { kind: "none" };

/**
 * What the composer's card shows for the agent: nothing (the flag is off, the agent or the computer is unknown), the sign-in flow, a line of why
 * there is no flow, or that the agent now answers as signed in (a check made after the failed start, so an old answer never hides the card).
 */
export const useHostSignIn = (target: HostSignInTarget | undefined): HostSignInView => {
    const enabled = useFeatureFlagEnabled(AGENT_SIGN_IN_FLAG) === true;
    const { data } = useAgentAuth(enabled && target !== undefined ? target.deviceId : skipToken);
    const now = useMinuteClock();
    const availability = signInAvailability(data);
    const agent = data?.agents.find((candidate) => candidate.agentKey === target?.agentKey);

    if (!enabled || target === undefined || data === undefined || data === null || availability === undefined || agent === undefined) {
        return NONE;
    }

    if (agent.state === "signed_in" && agent.checkedAt !== undefined && agent.checkedAt > target.since) {
        return { kind: "signed_in" };
    }

    if (availability !== "available") {
        return { kind: "unavailable", reason: availability };
    }

    // An agent not yet checked, or whose check failed, has no methods to show: the card offers Check.
    if (agent.methods.length > 0 && agent.methods.every((method) => !method.remote)) {
        return { kind: "unavailable", reason: "no_methods" };
    }

    return {
        agent,
        attempt: data.attempts.find((candidate) => candidate.agentKey === agent.agentKey),
        kind: "flow",
        otherRunning: signInRunningElsewhere(data.attempts, agent.agentKey, now),
    };
};

const HostSignInFlow: FC<{
    agent: AgentView;
    attempt: Attempt | undefined;
    deviceId: string;
    deviceName: string;
    lastSeenAt: number | undefined;
    otherRunning: boolean;
}> = ({ agent, attempt, deviceId, deviceName, lastSeenAt, otherRunning }) => {
    const actions = useAgentSignInActions(deviceId);
    const now = useMinuteClock();

    return (
        <div className="space-y-2">
            <AgentSignInAgent
                actions={actions}
                agent={agent}
                attempt={attempt}
                device={{ _id: deviceId, name: deviceName }}
                inChat
                online={isDeviceOnline(lastSeenAt, now)}
                otherRunning={otherRunning}
            />
        </div>
    );
};

/** The part of the signed-out card below its sentence: the flow, or the one line of why there is none. Nothing for a view with neither. */
const HostSignIn: FC<{ deviceId: string; deviceName: string; lastSeenAt: number | undefined; view: HostSignInView }> = ({
    deviceId,
    deviceName,
    lastSeenAt,
    view,
}) => {
    if (view.kind === "flow") {
        return (
            <HostSignInFlow
                agent={view.agent}
                attempt={view.attempt}
                deviceId={deviceId}
                deviceName={deviceName}
                lastSeenAt={lastSeenAt}
                otherRunning={view.otherRunning}
            />
        );
    }

    if (view.kind === "unavailable") {
        return <SignInUnavailableNote device={{ _id: deviceId, name: deviceName }} reason={view.reason} />;
    }

    return null;
};

export default HostSignIn;
