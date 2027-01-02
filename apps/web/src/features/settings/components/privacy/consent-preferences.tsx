"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import { StatusMessage } from "@neore/ui/components/status-message";
import type { FC } from "react";
import { useEffect } from "react";
import { useStore } from "zustand";

import SettingsCard from "@/components/settings/settings-card";
import { consentDialogRequests, useConsentCodeStatus } from "@/lib/consent/consent-requests";

const ConsentPreferences: FC = () => {
    const { t } = useLingui();
    // Asks the one `<ConsentDialog />` to open; a controlled second dialog could not close itself. Its code loads after the
    // page (`lib/consent/consent-host.tsx`), so the request waits here until it has arrived.
    const status = useConsentCodeStatus((state) => state.status);
    const isRequested = useStore(consentDialogRequests.store, (state) => state.pending !== null);

    // Left before the code arrived: the dialog must not open later on another page.
    useEffect(
        () => () => {
            consentDialogRequests.store.getState().take();
        },
        [],
    );

    return (
        <SettingsCard description={t`Manage your consent preferences for cookies and data processing`} title={t`Consent preferences`}>
            <CardContent className="space-y-4">
                <p className="text-muted-foreground text-sm">
                    {t`You can manage your consent preferences for different types of data processing, including analytics, marketing, and AI features.`}
                </p>
                <Button aria-busy={isRequested} onClick={() => consentDialogRequests.request(true)} variant="outline">
                    {isRequested ? t`Loading consent preferences…` : t`Manage consent preferences`}
                </Button>
                <StatusMessage className="text-destructive text-sm">
                    {status === "failed" && t`Consent preferences could not be loaded. Try again, or reload the page.`}
                </StatusMessage>
            </CardContent>
        </SettingsCard>
    );
};

export default ConsentPreferences;
