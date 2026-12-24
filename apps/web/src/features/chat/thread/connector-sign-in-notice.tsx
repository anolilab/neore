import type { FC } from "react";

import ConnectorSignInRow from "./connector-sign-in-row";
import { useConnectorSignIn, useSignedOutConnectors } from "./use-connector-sign-in";

/** Most connectors listed at once above the composer; the rest wait in Settings. */
const MAX_LISTED = 3;

/**
 * Above the composer: the connectors that need signing in again, so a person deals with them before the message is sent and
 * the reply has no tools from them. Nothing while the list is empty, not yet read, or the rollout flag is off.
 */
const ConnectorSignInNotice: FC = () => {
    const { connectors } = useSignedOutConnectors();
    const { signIn, startingSlug } = useConnectorSignIn();

    if (connectors.length === 0) {
        return null;
    }

    return (
        <div className="text-muted-foreground flex flex-col gap-1 px-3 pt-2 text-sm" role="status">
            {connectors.slice(0, MAX_LISTED).map((connector) => (
                <ConnectorSignInRow
                    connector={connector}
                    disabled={startingSlug !== undefined}
                    key={connector.slug}
                    onSignIn={signIn}
                    starting={startingSlug === connector.slug}
                />
            ))}
        </div>
    );
};

export default ConnectorSignInNotice;
