import { useLingui } from "@lingui/react/macro";
import { NEORE_TOOLS_KEY } from "@neore/backend/acp/own-tools-key";
import { serverKeyOf } from "@neore/backend/bots/tool-selectors";
import { Label } from "@neore/ui/components/label";
import { Switch } from "@neore/ui/components/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useId } from "react";

import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

interface CodingAgentSwitchProps {
    /** `neoreTools`: Neore's own tools (the person's chats, the chat's linked pull requests, workers and follow-ups), not a server of theirs. */
    server: { connectorSlug: string } | { neoreTools: true } | { url: string };
    /** Another saved server has the same address: neither can be allowed, since an allowed address could not say which one it means. */
    sharesAddress?: boolean;
}

/**
 * Lets coding agents on the person's own computers use this server (`acp/connected-servers.ts`). Off until switched on, and shown only to a person with a
 * paired computer, or where it is on already so it can be taken back.
 */
export const CodingAgentSwitch: FC<CodingAgentSwitchProps> = ({ server, sharesAddress = false }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { requestNouns } = useRequestWords();
    const switchId = useId();
    const detailsId = useId();
    const allowedOptions = crpc.acp.connected_servers.listCodingAgentServers.queryOptions({});
    const { data: allowed } = useQuery(allowedOptions);
    const { data: devices } = useQuery(crpc.devices.functions.listDevices.queryOptions({}));
    const { isPending, mutate } = useMutation(crpc.acp.connected_servers.setCodingAgentServer.mutationOptions());
    const isNeoreTools = "neoreTools" in server;
    const serverKey = isNeoreTools ? NEORE_TOOLS_KEY : serverKeyOf(server);

    if (allowed === undefined || serverKey === undefined) {
        return null;
    }

    const isAllowed = allowed.includes(serverKey);

    // A server over SSH and a machine paired by code run no agent that could use it.
    if (!isAllowed && !devices?.some((device) => device.transport === undefined)) {
        return null;
    }

    let details = sharesAddress
        ? t`Another of your servers has the same address, so coding agents can use neither. Remove one of them first.`
        : t`Claude Code, Codex and other agents in the desktop app can call its tools. Your sign-in stays with Neore. Anything that is not read-only asks you first. New chats pick up a change.`;

    let starts: string | undefined;
    let secrets: string | undefined;

    if (isNeoreTools) {
        details = t`Claude Code, Codex and other agents in the desktop app can read what you typed in your own chats, chats with a coding agent on one of your computers included, in the same space and the computer's projects, and the ${requestNouns} linked to their chat. They can also read the assistant's replies in cloud chats that never held anyone else's words, but never the replies of an agent on a computer. They can also change the ${requestNouns} linked to their chat, as you: reply to a comment, resolve a thread, re-run checks, edit the title and description, and start a watch that tells you when something changes. You are asked each time, unless you set that tool to Auto and the message they work on is your own. A watch always asks, and they can never merge. They never see chats shared with others, or group, public or locked chats. An agent can send what it reads anywhere it can reach, so turn this on only for agents you trust. New chats pick up a change.`;
        starts = t`They can also start workers, other agents that do one task in a chat of their own: in the cloud, where a worker can only search and read the public web, or on this computer, in the same folder. With assistant follow-ups on in your settings, they can offer reminders and recurring tasks too. You are asked before every follow-up and every worker on a computer, and before a worker in the cloud unless you set Delegate To Sub Agent to Auto and the message they work on is your own.`;
        secrets = t`They can also ask you for an API key or a token. You are asked first, then type it on a card in Neore. It is saved in your account, where the card says, and the agent never gets it.`;
    }

    const handleChange = (next: boolean) => {
        mutate(
            { allowed: next, serverKey },
            {
                onError: (error) => showError(error instanceof Error ? error : t`Failed to change what coding agents can use`),
                onSettled: () => {
                    void queryClient.invalidateQueries({ queryKey: allowedOptions.queryKey });
                },
            },
        );
    };

    return (
        <div className="mt-2 flex items-start justify-between gap-4 border-t pt-2">
            <div className="space-y-0.5">
                <Label htmlFor={switchId}>
                    {isNeoreTools ? t`Let coding agents read my chats and work on ${requestNouns}` : t`Use in coding agents on my computers`}
                </Label>
                <div className="text-muted-foreground space-y-1 text-xs" id={detailsId}>
                    <p>{details}</p>
                    {starts !== undefined && <p>{starts}</p>}
                    {secrets !== undefined && <p>{secrets}</p>}
                </div>
            </div>
            <Switch
                aria-describedby={detailsId}
                checked={isAllowed}
                disabled={isPending || (sharesAddress && !isAllowed)}
                id={switchId}
                onCheckedChange={handleChange}
            />
        </div>
    );
};
