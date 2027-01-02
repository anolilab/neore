import { useHasConsentPreferences, useSetActiveUI, useSnapshot } from "@c15t/react";
import { ConsentDialog as StockDialog } from "@c15t/react/components/consent-dialog";
import { useEffect } from "react";

import { consentDialogRequests, useConsentCodeStatus } from "./consent-requests";
import isPolicySettled from "./policy-settled";

/**
 * The dialog of `c15t`, opened from the consent banner or from outside this code by the privacy settings (`consentDialogRequests`).
 *
 * A request from outside waits for the policy: asked for before it, the dialog closes again when the policy arrives, and the request
 * would be gone. Without a policy (a consent backend that cannot be reached) the library has no dialog to show, and the person is told.
 */
const ConsentDialog = () => {
    const setActiveUI = useSetActiveUI();
    const isSettled = isPolicySettled(useSnapshot());
    const hasDialog = useHasConsentPreferences();

    useEffect(() => {
        if (!isSettled) {
            return undefined;
        }

        return consentDialogRequests.consume(() => {
            useConsentCodeStatus.setState({ status: hasDialog ? "ready" : "failed" });

            if (hasDialog) {
                setActiveUI("dialog");
            }
        });
    }, [hasDialog, isSettled, setActiveUI]);

    return <StockDialog />;
};

export default ConsentDialog;
