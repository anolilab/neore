import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

import type { SignedOutConnector } from "./use-connector-sign-in";

interface ConnectorSignInRowProps {
    connector: SignedOutConnector;
    disabled: boolean;
    onSignIn: (connector: SignedOutConnector) => void;
    /** Offered where the person may leave the connector out of this chat: the button that does it. */
    onTurnOff?: (connector: SignedOutConnector) => void;
    starting: boolean;
}

/** One connector or own server that needs signing in again: what happened to it, the button that starts the sign-in, and where offered, the one that leaves it out of this chat. */
const ConnectorSignInRow: FC<ConnectorSignInRowProps> = ({ connector, disabled, onSignIn, onTurnOff, starting }) => {
    const { t } = useLingui();
    const { kind, name } = connector;

    return (
        <div className="flex flex-wrap items-center gap-2">
            <span>{kind === "signed_out" ? t`${name} needs you to sign in again` : t`${name} could not be reached`}</span>
            <Button
                aria-label={t`Sign in to ${name}`}
                disabled={disabled || starting}
                onClick={() => onSignIn(connector)}
                size="sm"
                type="button"
                variant="outline"
            >
                {starting ? t`Opening…` : t`Sign in`}
            </Button>
            {onTurnOff && (
                <Button
                    aria-label={t`Turn off ${name} for this chat`}
                    disabled={disabled || starting}
                    onClick={() => onTurnOff(connector)}
                    size="sm"
                    type="button"
                    variant="ghost"
                >
                    {t`Turn off for this chat`}
                </Button>
            )}
        </div>
    );
};

export default ConnectorSignInRow;
