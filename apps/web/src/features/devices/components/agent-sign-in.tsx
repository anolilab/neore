import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

import { copySignInText, safeSignInLink, signInEndText, signInRefusalText } from "../lib/agent-sign-in-text";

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

type Attempt = NonNullable<ReturnType<typeof useAgentAuth>["data"]>["attempts"][number];

const useAgentAuth = (deviceId: string) => {
    const crpc = useCRPC();

    return useQuery(crpc.devices.auth.getAgentAuth.queryOptions({ deviceId: deviceId as Id<"devices"> }));
};

/**
 * The sign-in link of a waiting attempt, with the address's host first. Only a plain `https` address is a link here: the backend checks it
 * and the computer signed it, and it is checked again before it becomes an anchor. The agent's own words beside it are shown as written.
 */
const SignInLink: FC<{ attempt: Attempt; busy: boolean; onCancel: () => void }> = ({ attempt, busy, onCancel }) => {
    const { t } = useLingui();
    const link = attempt.link === undefined ? undefined : safeSignInLink(attempt.link);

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
            {attempt.message !== undefined && (
                <div className="flex items-center gap-2">
                    <p className="min-w-0 flex-1 text-sm break-words">{attempt.message}</p>
                    <Button
                        onClick={() => {
                            void copySignInText(attempt.message ?? "");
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

const AgentSignInRows: FC<{ device: DeviceRef; online: boolean }> = ({ device, online }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const { data } = useAgentAuth(device._id);
    const check = useMutation(crpc.devices.auth.checkAgentAuth.mutationOptions());
    const start = useMutation(crpc.devices.auth.startAgentSignIn.mutationOptions());
    const cancel = useMutation(crpc.devices.auth.cancelAgentSignIn.mutationOptions());
    const signOut = useMutation(crpc.devices.auth.signOutAgent.mutationOptions());

    if (data === undefined || data === null || data.agents.length === 0) {
        return null;
    }

    if (data.updateRequired) {
        return <p className="text-muted-foreground text-xs">{t`Update the Neore app on ${device.name} to sign in to its coding agents from here.`}</p>;
    }

    if (data.remoteAllowed !== true) {
        return (
            <p className="text-muted-foreground text-xs">
                {t`To sign in to the coding agents on ${device.name} from here, turn on "Let my other devices sign in coding agents on this computer" in the Neore app on that computer.`}
            </p>
        );
    }

    const deviceId = device._id as Id<"devices">;
    const busy = check.isPending || start.isPending || cancel.isPending || signOut.isPending;
    const onError = (error: unknown): void => {
        toast.error(signInRefusalText(error, i18n));
    };

    return (
        <ul aria-label={t`Sign-in of the coding agents on ${device.name}`} className="basis-full space-y-3">
            {data.agents.map((agent) => {
                const attempt = data.attempts.find((candidate) => candidate.agentKey === agent.agentKey);
                const running = attempt?.state === "starting" || attempt?.state === "waiting";
                const remoteMethods = agent.methods.filter((method) => method.remote);
                const otherMethods = agent.methods.some((method) => !method.remote);

                return (
                    <li className="space-y-2" key={agent.agentKey}>
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium">{agent.agentLabel}</span>
                            <StateBadge state={agent.state} />
                            {agent.problem !== undefined && <span className="text-muted-foreground text-xs">{signInEndText(agent.problem, i18n)}</span>}
                        </div>
                        {attempt?.state === "starting" && <p className="text-sm" role="status">{t`Starting the sign-in…`}</p>}
                        {attempt?.state === "waiting" && (
                            <SignInLink attempt={attempt} busy={busy} onCancel={() => cancel.mutate({ agentKey: agent.agentKey, deviceId }, { onError })} />
                        )}
                        {attempt !== undefined && (attempt.state === "failed" || attempt.state === "cancelled") && (
                            <p className="text-sm" role="status">
                                {signInEndText(attempt.error, i18n)}
                            </p>
                        )}
                        {!running && (
                            <div className="flex flex-wrap items-center gap-2">
                                <Button
                                    disabled={!online || busy}
                                    onClick={() => check.mutate({ agentKey: agent.agentKey, deviceId }, { onError })}
                                    size="sm"
                                    variant="outline"
                                >
                                    {t`Check`}
                                </Button>
                                {agent.state !== "signed_in" &&
                                    remoteMethods.map((method) => (
                                        <Button
                                            disabled={!online || busy}
                                            key={method.id}
                                            onClick={() => start.mutate({ agentKey: agent.agentKey, deviceId, methodId: method.id }, { onError })}
                                            size="sm"
                                            variant="outline"
                                        >
                                            {t`Sign in with ${method.name}`}
                                        </Button>
                                    ))}
                                {agent.state === "signed_in" && agent.canSignOut && (
                                    <Button
                                        disabled={!online || busy}
                                        onClick={() => signOut.mutate({ agentKey: agent.agentKey, deviceId }, { onError })}
                                        size="sm"
                                        variant="outline"
                                    >
                                        {t`Sign out`}
                                    </Button>
                                )}
                            </div>
                        )}
                        {!running && agent.state === "signed_out" && (remoteMethods.length === 0 || otherMethods) && (
                            <p className="text-muted-foreground text-xs">{t`Other ways to sign in are finished in the Neore app on ${device.name}.`}</p>
                        )}
                    </li>
                );
            })}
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
