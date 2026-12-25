import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { SignInUnavailableReason } from "@neore/client-runtime";
import { signInAgentRow, signInAvailability } from "@neore/client-runtime";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

import { copySignInText, signInEndText, signInRefusalText, uncheckedAgentText } from "../lib/agent-sign-in-text";

/** Off by default: the rows below start a sign-in on the person's computer, so they are switched on per account, beside the computer's own switch. */
export const AGENT_SIGN_IN_FLAG = "agent-sign-in-relay";

interface DeviceRef {
    _id: string;
    name: string;
}

/** What an agent's sign-in looks like to the person. The state is the agent's own answer, asked of the computer. */
const StateBadge: FC<{ state: "signed_in" | "signed_out" | "unknown" | undefined }> = ({ state }) => {
    const { t } = useLingui();

    switch (state) {
        case "signed_in": {
            return <Badge variant="secondary">{t`Signed in`}</Badge>;
        }
        case "signed_out": {
            return <Badge variant="outline">{t`Signed out`}</Badge>;
        }
        case "unknown": {
            return <Badge variant="outline">{t`Unknown`}</Badge>;
        }
        default: {
            return <Badge variant="outline">{t`Not checked`}</Badge>;
        }
    }
};

type AgentAuth = NonNullable<ReturnType<typeof useAgentAuth>["data"]>;
export type Attempt = AgentAuth["attempts"][number];
export type AgentView = AgentAuth["agents"][number];

/** The computer's coding agents with their sign-in state, and each agent's latest sign-in. The link and the agent's words are in an attempt only while it waits. */
export const useAgentAuth = (deviceId: string | typeof skipToken) => {
    const crpc = useCRPC();

    return useQuery(crpc.devices.auth.getAgentAuth.queryOptions(deviceId === skipToken ? skipToken : { deviceId: deviceId as Id<"devices"> }));
};

/** The calls a sign-in makes, with the one `busy` that holds every button while any is in flight. */
export const useAgentSignInActions = (deviceId: string) => {
    const { i18n } = useLingui();
    const crpc = useCRPC();
    const check = useMutation(crpc.devices.auth.checkAgentAuth.mutationOptions());
    const start = useMutation(crpc.devices.auth.startAgentSignIn.mutationOptions());
    const cancel = useMutation(crpc.devices.auth.cancelAgentSignIn.mutationOptions());
    const signOut = useMutation(crpc.devices.auth.signOutAgent.mutationOptions());
    const onError = (error: unknown): void => {
        toast.error(signInRefusalText(error, i18n));
    };

    return {
        busy: check.isPending || start.isPending || cancel.isPending || signOut.isPending,
        cancel: (agentKey: string) => cancel.mutate({ agentKey, deviceId: deviceId as Id<"devices"> }, { onError }),
        check: (agentKey: string) => check.mutate({ agentKey, deviceId: deviceId as Id<"devices"> }, { onError }),
        signOut: (agentKey: string) => signOut.mutate({ agentKey, deviceId: deviceId as Id<"devices"> }, { onError }),
        start: (agentKey: string, methodId: string) => start.mutate({ agentKey, deviceId: deviceId as Id<"devices">, methodId }, { onError }),
    };
};

/** The one line of why a sign-in cannot start from here (the Neore app on the computer is old, or its own switch is off). */
export const SignInUnavailableNote: FC<{ device: { name: string }; reason: SignInUnavailableReason }> = ({ device, reason }) => {
    const { t } = useLingui();

    if (reason === "no_methods") {
        return <p className="text-muted-foreground text-xs">{t`Other ways to sign in are finished in the Neore app on ${device.name}.`}</p>;
    }

    return reason === "update" ? (
        <p className="text-muted-foreground text-xs">{t`Update the Neore app on ${device.name} to sign in to its coding agents from here.`}</p>
    ) : (
        <p className="text-muted-foreground text-xs">
            {t`To sign in to the coding agents on ${device.name} from here, turn on "Let my other devices sign in coding agents on this computer" in the Neore app on that computer.`}
        </p>
    );
};

/**
 * The sign-in link of a waiting attempt, with the address's host first. Only a plain `https` address is a link here: the backend checks it
 * and the computer signed it, and it is checked again before it becomes an anchor. The agent's own words beside it are shown as written.
 */
const SignInLink: FC<{ busy: boolean; link: { host: string; href: string } | undefined; message: string | undefined; onCancel: () => void }> = ({
    busy,
    link,
    message,
    onCancel,
}) => {
    const { t } = useLingui();

    return (
        <div className="space-y-2" role="status">
            {link === undefined ? (
                <p className="text-sm">{t`Waiting for the agent's sign-in link…`}</p>
            ) : (
                <>
                    <p className="text-sm">{t`Open this page to finish signing in. It opens ${link.host}.`}</p>
                    <a className="text-foreground text-sm font-medium underline underline-offset-4" href={link.href} rel="noopener noreferrer" target="_blank">
                        {t`Open the sign-in page`}
                    </a>
                </>
            )}
            {message !== undefined && (
                <div className="flex items-center gap-2">
                    <p className="min-w-0 flex-1 text-sm break-words">{message}</p>
                    <Button
                        onClick={() => {
                            void copySignInText(message);
                        }}
                        size="sm"
                        variant="outline"
                    >
                        {t`Copy`}
                    </Button>
                </div>
            )}
            <Button disabled={busy} onClick={onCancel} size="sm" variant="ghost">
                {t`Cancel`}
            </Button>
        </div>
    );
};

/**
 * One coding agent's sign-in: its state, the sign-in that runs (the page's link and the agent's words, only while it waits), and the buttons to check
 * it, sign it in with a method that sends a link, cancel that, and sign it out. The settings rows and the composer's card both show this.
 */
export const AgentSignInAgent: FC<{
    actions: ReturnType<typeof useAgentSignInActions>;
    agent: AgentView;
    attempt: Attempt | undefined;
    device: { name: string };

    /**
     * The chat's own card: the chat has just found the agent signed out, so the name (the card says it) and the stored badge are left out, a sign-in is
     * offered whatever the stored state says, and there is no Sign out.
     */
    inChat?: boolean;
    online: boolean;
}> = ({ actions, agent, attempt, device, inChat = false, online }) => {
    const { i18n, t } = useLingui();
    const { busy } = actions;
    const row = signInAgentRow(agent, attempt, { inChat });

    return (
        <>
            <div className="flex flex-wrap items-center gap-2">
                {!inChat && <span className="text-sm font-medium">{agent.agentLabel}</span>}
                {!inChat && <StateBadge state={agent.state} />}
                {agent.problem !== undefined && <span className="text-muted-foreground text-xs">{signInEndText(agent.problem, i18n)}</span>}
            </div>
            {row.pending?.state === "starting" && <p className="text-sm" role="status">{t`Starting the sign-in…`}</p>}
            {row.pending?.state === "waiting" && (
                <SignInLink busy={busy} link={row.pending.link} message={row.pending.message} onCancel={() => actions.cancel(agent.agentKey)} />
            )}
            {row.ended !== undefined && (
                <p className="text-sm" role="status">
                    {signInEndText(row.ended.reason, i18n)}
                </p>
            )}
            {row.showCheck && inChat && agent.checkedAt === undefined && <p className="text-muted-foreground text-xs">{uncheckedAgentText(i18n)}</p>}
            {row.showCheck && (
                <div className="flex flex-wrap items-center gap-2">
                    <Button disabled={!online || busy} onClick={() => actions.check(agent.agentKey)} size="sm" variant="outline">
                        {t`Check`}
                    </Button>
                    {row.signInMethods.map((method) => (
                        <Button disabled={!online || busy} key={method.id} onClick={() => actions.start(agent.agentKey, method.id)} size="sm" variant="outline">
                            {t`Sign in with ${method.name}`}
                        </Button>
                    ))}
                    {row.showSignOut && (
                        <Button disabled={!online || busy} onClick={() => actions.signOut(agent.agentKey)} size="sm" variant="outline">
                            {t`Sign out`}
                        </Button>
                    )}
                </div>
            )}
            {row.finishOnComputer && <SignInUnavailableNote device={device} reason="no_methods" />}
        </>
    );
};

const AgentSignInRows: FC<{ device: DeviceRef; online: boolean }> = ({ device, online }) => {
    const { t } = useLingui();
    const { data } = useAgentAuth(device._id);
    const actions = useAgentSignInActions(device._id);
    const availability = signInAvailability(data);

    if (data === undefined || data === null || data.agents.length === 0 || availability === undefined) {
        return null;
    }

    if (availability !== "available") {
        return <SignInUnavailableNote device={device} reason={availability} />;
    }

    return (
        <ul aria-label={t`Sign-in of the coding agents on ${device.name}`} className="basis-full space-y-3">
            {data.agents.map((agent) => (
                <li className="space-y-2" key={agent.agentKey}>
                    <AgentSignInAgent
                        actions={actions}
                        agent={agent}
                        attempt={data.attempts.find((candidate) => candidate.agentKey === agent.agentKey)}
                        device={device}
                        online={online}
                    />
                </li>
            ))}
        </ul>
    );
};

/**
 * Each coding agent of a paired computer with whether it is signed in, and the buttons to check it, sign it in with a method that sends a link,
 * cancel that, and sign it out. Neore never sees a login: the agent signs itself in on the computer and the person finishes on the provider's own
 * page. Behind a flag, and only once the computer's own switch (set in the Neore app there) is on.
 */
const AgentSignIn: FC<{ device: DeviceRef; online: boolean }> = ({ device, online }) => {
    const enabled = useFeatureFlagEnabled(AGENT_SIGN_IN_FLAG) === true;

    return enabled ? <AgentSignInRows device={device} online={online} /> : null;
};

export default AgentSignIn;
