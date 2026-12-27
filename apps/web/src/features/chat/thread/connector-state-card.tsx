import { useLingui } from "@lingui/react/macro";
import type { ConnectorStatePart } from "@neore/backend/agent/connector-state-shape";
import { connectorStateKey } from "@neore/backend/agent/connector-state-shape";
import { Button } from "@neore/ui/components/button";
import { CheckIcon, ProhibitIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";

import ConnectorSignInRow from "./connector-sign-in-row";
import { useConnectorSignIn, useSignedOutConnectors } from "./use-connector-sign-in";
import useThreadConnectorOff from "./use-thread-connector-off";

interface ConnectorStateCardProps {
    /** The connectors the reply's run could not use. */
    parts: ReadonlyArray<ConnectorStatePart>;
    /** The person the reply was written for: the card is theirs, and nobody else's sign-in is started from it. */
    replyUserId: string | undefined;
}

/**
 * Under a reply: the connectors and own servers its run could not use, each with a sign-in button and, in the owner's own chat, one that leaves
 * the connector out of this chat. After the person signs in again (the callback page returns here) the same line says it is signed
 * in; a connector turned off for the chat says so, with the way back. Shown only to the person the reply was written for.
 */
const ConnectorStateCard: FC<ConnectorStateCardProps> = ({ parts, replyUserId }) => {
    const { t } = useLingui();
    const { data: session } = useAuthSession();
    const { connectors, enabled, isLoaded } = useSignedOutConnectors({ freshOnMount: true });
    const { dialog, signIn, startingKey } = useConnectorSignIn();
    const chat = useThreadConnectorOff();

    // Off for the person (the rollout flag), the cards a reply already carries are hidden too.
    if (!enabled || replyUserId === undefined || session?.user?.id !== replyUserId) {
        return null;
    }

    return (
        <div className="text-muted-foreground mb-2 flex flex-col gap-1 text-sm" role="status">
            {parts.map((part) => {
                // Unknown until the read lands: the card keeps showing what the reply recorded.
                const current = connectors.find((connector) => connectorStateKey(connector) === connectorStateKey(part));
                const { name, slug, source } = part;
                const key = connectorStateKey(part);

                if (chat.available && chat.isOff(slug, source)) {
                    return (
                        <div className="flex flex-wrap items-center gap-2" key={key}>
                            <ProhibitIcon aria-hidden="true" className="size-4 shrink-0" />
                            <span>{t`${name} is turned off for this chat`}</span>
                            <Button
                                aria-label={t`Turn ${name} back on for this chat`}
                                disabled={chat.pending}
                                onClick={() => chat.setOff(slug, false, source)}
                                size="sm"
                                type="button"
                                variant="ghost"
                            >
                                {t`Turn back on`}
                            </Button>
                        </div>
                    );
                }

                if (isLoaded && current === undefined) {
                    return (
                        <div className="flex items-center gap-2" key={key}>
                            <CheckIcon aria-hidden="true" className="size-4 shrink-0" />
                            <span>{t`${name} is signed in again`}</span>
                        </div>
                    );
                }

                return (
                    <ConnectorSignInRow
                        connector={{ kind: current?.kind ?? part.kind, name, slug, ...(source && { source }) }}
                        disabled={startingKey !== undefined || chat.pending}
                        key={key}
                        onSignIn={signIn}
                        onTurnOff={chat.available ? () => chat.setOff(slug, true, source) : undefined}
                        starting={startingKey === key}
                    />
                );
            })}
            {dialog}
        </div>
    );
};

export default ConnectorStateCard;
