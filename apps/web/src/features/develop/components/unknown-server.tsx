"use client";

import { useLingui } from "@lingui/react/macro";
import { Button, buttonVariants } from "@neore/ui/components/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@neore/ui/components/empty";

import SettingsLink from "@/components/settings/settings-link";

/** A link to a repository, or to the lists, of a server this account has not connected, or no longer has: no other host is asked for it. */
const UnknownServer = ({ address, onBack }: { address: string; onBack: () => void }) => {
    const { t } = useLingui();
    const [server = ""] = address.split("/", 1);

    return (
        <Empty>
            <EmptyHeader>
                <EmptyTitle>{t`${server} is not connected`}</EmptyTitle>
                <EmptyDescription>{t`${address} is on a Git server your account has no access token for. Connect it in the settings to read it here.`}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex-row justify-center">
                <SettingsLink className={buttonVariants()} tab="connectors">
                    {t`Connect a Git server`}
                </SettingsLink>
                <Button onClick={onBack} variant="outline">
                    {t`Back to Develop`}
                </Button>
            </EmptyContent>
        </Empty>
    );
};

export default UnknownServer;
