"use client";

import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";

import SettingsLink from "@/components/settings/settings-link";

export type ReadFailureStatus = "forbidden" | "host_error" | "needs_reconnect" | "not_connected" | "not_found" | "rate_limited" | "signed_out";

/** What a failed read means to the person, and what to do about it. `retryAt` is when the host takes requests again, if it said. */
const FailureNotice = ({ label, retryAt, status }: { label: string; retryAt?: number; status: ReadFailureStatus }) => {
    const { i18n, t } = useLingui();
    const retryTime = retryAt === undefined ? undefined : new Date(retryAt).toLocaleTimeString(i18n.locale, { hour: "2-digit", minute: "2-digit" });
    const messages: Record<ReadFailureStatus, { description: string; title: string }> = {
        forbidden: {
            description: t`${label} refused this request. Your account may lack access, or an organization may require you to authorize the app.`,
            title: t`No access`,
        },
        host_error: { description: t`${label} could not be reached or answered unexpectedly. Try again in a moment.`, title: t`Could not load this` },
        needs_reconnect: { description: t`Your ${label} sign-in has expired. Connect it again to keep reading.`, title: t`Sign in to ${label} again` },
        not_connected: { description: t`Connect ${label} to see what needs your review here.`, title: t`${label} is not connected` },
        not_found: { description: t`It does not exist, or your ${label} account cannot see it.`, title: t`Not found` },
        signed_out: { description: t`Your session has expired. Reload the page and sign in again.`, title: t`Your session has expired` },
        rate_limited: {
            description:
                retryTime === undefined
                    ? t`${label} is limiting requests for this account. Try again in a few minutes.`
                    : t`${label} is limiting requests for this account until ${retryTime}.`,
            title: t`Rate limited`,
        },
    };
    const { description, title } = messages[status];
    const needsConnection = status === "needs_reconnect" || status === "not_connected";

    return (
        <Alert role={needsConnection ? "status" : "alert"} variant={needsConnection ? "default" : "destructive"}>
            <AlertTitle>{title}</AlertTitle>
            <AlertDescription>
                {description}
                {needsConnection && (
                    <>
                        {" "}
                        <SettingsLink className="text-primary-text font-medium underline" tab="connectors">
                            {t`Open connectors`}
                        </SettingsLink>
                    </>
                )}
            </AlertDescription>
        </Alert>
    );
};

export default FailureNotice;
