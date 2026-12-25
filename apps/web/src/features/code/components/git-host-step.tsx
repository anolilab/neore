import { useLingui } from "@lingui/react/macro";
import { hostsOf } from "@neore/backend/source-control/develop-hosts";
import { Button, buttonVariants } from "@neore/ui/components/button";
import type { FC } from "react";

import SettingsLink from "@/components/settings/settings-link";
import { useDevelopHost } from "@/features/develop/lib/use-develop";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import SetupStepRow, { SETUP_TAP_TARGET } from "@/features/onboarding/components/setup-step-row";

/**
 * The "connect a Git host" row of the Code setup list. Done once the account has a grant; there is nothing to skip.
 * `withAction` is off where settings cannot open on top of the page, such as the welcome dialog.
 */
const GitHostStep: FC<{ withAction?: boolean }> = ({ withAction = true }) => {
    const { t } = useLingui();
    const { requestNouns } = useRequestWords();
    const title = t`Connect a Git host`;
    const host = useDevelopHost();
    // A failed read wins over what the cache still holds: the query does not retry by itself, so the row offers it.
    const failed = host.isError;
    // A retry keeps `isError` until it answers: the row says it is checking again, and says so if it fails once more.
    const retrying = failed && host.isFetching;
    const connected = !failed && host.data !== undefined && hostsOf(host.data).some((candidate) => candidate.connected);
    let statusLabel = t`To do`;

    if (retrying) {
        statusLabel = t`Checking`;
    } else if (failed) {
        statusLabel = t`Could not check`;
    } else if (connected) {
        statusLabel = t`Done`;
    } else if (host.data === undefined) {
        statusLabel = t`Checking`;
    }

    return (
        <SetupStepRow description={t`Connect a Git host to review ${requestNouns} here.`} done={connected} statusLabel={statusLabel} title={title}>
            {failed && !retrying && (
                // Said once as it fails, like the other steps' changes: a user already on the page would not see the row change. A
                // new alert for each failure, so a retry that fails again is said again.
                <span className="sr-only" key={host.errorUpdateCount} role="alert">
                    {t`${title} could not be checked.`}
                </span>
            )}
            {failed && (
                <Button
                    className={SETUP_TAP_TARGET}
                    disabled={host.isFetching}
                    onClick={() => {
                        host.refetch().catch(() => {});
                    }}
                    size="sm"
                    variant="ghost"
                >
                    {t`Retry`}
                    <span className="sr-only">: {t`Connect a Git host`}</span>
                </Button>
            )}
            {!connected && withAction && (
                <SettingsLink className={`${buttonVariants({ size: "sm", variant: "outline" })} ${SETUP_TAP_TARGET}`} tab="connectors">
                    {t`Open Connectors`}
                    <span className="sr-only">: {t`Connect a Git host`}</span>
                </SettingsLink>
            )}
        </SetupStepRow>
    );
};

export default GitHostStep;
