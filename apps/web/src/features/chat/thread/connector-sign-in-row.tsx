import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

import type { SignedOutConnector } from "./use-connector-sign-in";

interface ConnectorSignInRowProps {
    connector: SignedOutConnector;
    disabled: boolean;
    onSignIn: (slug: string) => void;
    starting: boolean;
}

/** One connector that needs signing in again: what happened to it, and the button that starts the sign-in. */
const ConnectorSignInRow: FC<ConnectorSignInRowProps> = ({ connector, disabled, onSignIn, starting }) => {
    const { t } = useLingui();
    const { kind, name, slug } = connector;

    return (
        <div className="flex flex-wrap items-center gap-2">
            <span>{kind === "signed_out" ? t`${name} needs you to sign in again` : t`${name} could not be reached`}</span>
            <Button aria-label={t`Sign in to ${name}`} disabled={disabled || starting} onClick={() => onSignIn(slug)} size="sm" type="button" variant="outline">
                {starting ? t`Opening…` : t`Sign in`}
            </Button>
        </div>
    );
};

export default ConnectorSignInRow;
