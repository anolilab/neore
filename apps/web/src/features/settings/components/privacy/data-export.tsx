"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import { Progress, ProgressValue } from "@neore/ui/components/progress";
import { formatDate } from "@neore/ui/utils/locale-format";
import { onlineManager, useMutation, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import { useImpersonationState } from "@/features/admin/hooks/use-is-impersonating";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { authClient } from "@/lib/auth/client";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";
import { StatusMessage } from "@neore/ui/components/status-message";

/** Mirrors the `export` half of `gdpr_functions.getGdprStatus` — those fields are nullable. */
interface ExportStatus {
    _id: string;
    currentStep?: string | null;
    errorMessage?: string | null;
    expiresAt?: number | null;
    hasFile?: boolean;
    /** Whether the export has its second file, the removed callback hosts. Absent for an export made before that file existed. */
    hasRevocationsFile?: boolean;
    progress?: number | null;
    status: string;
}

interface DataExportProps {
    exportStatus?: ExportStatus | null;
    isLoading: boolean;
}

const DataExport: FC<DataExportProps> = ({ exportStatus, isLoading }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const requestExportMutation = useMutation(crpc.gdpr.functions.requestDataExport.mutationOptions());
    const cancelExportMutation = useMutation(crpc.gdpr.functions.cancelStuckExport.mutationOptions());
    // A link is asked for now or not at all: `networkMode: "always"` keeps TanStack from pausing the request while offline, and the handler
    // refuses before sending it, so a link is never fetched later for a click the owner has forgotten.
    const { mutateAsync: getDownloadUrl } = useMutation({ ...useLunoraActionOptions(api.gdpr.functions.getExportDownloadUrl), networkMode: "always" });
    const { mutateAsync: getRevocationsDownloadUrl } = useMutation({
        ...useLunoraActionOptions(api.gdpr.functions.getExportRevocationsDownloadUrl),
        networkMode: "always",
    });
    const { data: session } = useAuthSession();
    const userId = session?.user.id;

    const downloadRef = useRef<HTMLButtonElement>(null);
    const revocationsRef = useRef<HTMLButtonElement>(null);
    const [isRequesting, setIsRequesting] = useState(false);
    const [isDownloading, setIsDownloading] = useState(false);
    const [isDownloadingRevocations, setIsDownloadingRevocations] = useState(false);
    const [isCancelling, setIsCancelling] = useState(false);
    // The link of the file that was asked for, kept on screen: a browser that blocks the new tab gives the page no sign of it.
    const [readyLink, setReadyLink] = useState<{ account: string; url: string } | null>(null);
    // The server refuses to start or download an export for an admin acting as the owner.
    const impersonation = useImpersonationState();
    const canExport = impersonation === "self";

    const handleRequestExport = async () => {
        try {
            setIsRequesting(true);
            await requestExportMutation.mutateAsync({});
            toast.success(t`Export request submitted. You will receive an email when it's ready.`);
        } catch (error: any) {
            toast.error(error?.message || t`Failed to request export`);
        } finally {
            setIsRequesting(false);
        }
    };

    /** The signed-in account right now, read from the session itself: a component's own state stops tracking it once the tab unmounts. */
    const signedInUser = async (): Promise<string | undefined> => {
        try {
            // A read with its own query skips the shared and cookie caches, which can predate an account switch.
            const { data } = await authClient.getSession({ query: { disableCookieCache: true } });

            // An admin acting as the owner is refused, as the server refuses their changes: no account counts as signed in.
            return data?.session?.impersonatedBy ? undefined : data?.user.id;
        } catch {
            return undefined;
        }
    };

    /**
     * Asks for a link and opens it, only while online and only for the account the download was requested for: the request names that
     * account, so the server refuses an export that is not its, and the signed-in account is read again just before the file opens.
     */
    const download = async (
        fetchUrl: (askedFor: string) => Promise<{ url?: string | null } | undefined>,
        failure: string,
        button: HTMLButtonElement | null,
    ) => {
        setReadyLink(null);

        if (!onlineManager.isOnline()) {
            toast.error(t`You are offline. Try again when the connection returns.`);

            return;
        }

        const askedFor = await signedInUser();

        if (askedFor === undefined || askedFor !== userId) {
            toast.error(failure);

            return;
        }

        try {
            const result = await fetchUrl(askedFor);

            if ((await signedInUser()) !== askedFor) {
                toast.error(failure);

                return;
            }

            if (result?.url) {
                // With `noopener` the call returns null even when the tab opens, so it says nothing about a blocked popup: the link stays.
                window.open(result.url, "_blank", "noopener,noreferrer");
                setReadyLink({ account: askedFor, url: result.url });
            } else {
                // The file is gone (the export expired): say so, and read the status again so the button for it goes away.
                toast.error(t`This download is no longer available.`);
                await queryClient.invalidateQueries({ queryKey: crpc.gdpr.functions.getGdprStatus.queryKey({}) });
            }
        } catch (error: any) {
            toast.error(error?.message || failure);
        } finally {
            // The button that was pressed keeps focus through the request; if focus fell to the page anyway, it comes back.
            if (document.activeElement === null || document.activeElement === document.body) {
                button?.focus();
            }
        }
    };

    // The signed URL is never in the page: the fallback is a button, and the account is read fresh, not from the cached hook, both while
    // the button is shown and when it is pressed.
    useEffect(() => {
        if (readyLink === null) {
            return undefined;
        }

        let cancelled = false;
        const check = async () => {
            const account = await signedInUser();

            if (!cancelled && account !== readyLink.account) {
                setReadyLink(null);
            }
        };

        void check();

        return () => {
            cancelled = true;
        };
        // `signedInUser` only reads the session; the link and the cached account are what should trigger a new check.
    }, [readyLink, userId]);

    const openReadyLink = async () => {
        if (readyLink === null) {
            return;
        }

        // Opened now, inside the press: the session read below takes long enough for the browser to stop counting this as a user action.
        // The blank tab is given the URL only once the read has passed, and is closed if it has not.
        const tab = window.open("about:blank", "_blank");

        if (tab) {
            tab.opener = null;
        }

        if ((await signedInUser()) !== readyLink.account) {
            tab?.close();
            setReadyLink(null);
            toast.error(t`This download is no longer available.`);

            return;
        }

        if (tab) {
            tab.location.href = readyLink.url;
        } else {
            window.open(readyLink.url, "_blank", "noopener,noreferrer");
        }
    };

    const handleDownload = async () => {
        setIsDownloading(true);
        await download((account) => getDownloadUrl({ expectedUserId: account }), t`Failed to download export`, downloadRef.current);
        setIsDownloading(false);
    };

    const handleDownloadRevocations = async () => {
        setIsDownloadingRevocations(true);
        await download((account) => getRevocationsDownloadUrl({ expectedUserId: account }), t`Failed to download removed hosts`, revocationsRef.current);
        setIsDownloadingRevocations(false);
    };

    const handleCancel = async () => {
        try {
            setIsCancelling(true);
            await cancelExportMutation.mutateAsync({});
            toast.success(t`Export cancelled`);
        } catch (error: any) {
            toast.error(error?.message || t`Failed to cancel export`);
        } finally {
            setIsCancelling(false);
        }
    };

    const isProcessing = exportStatus?.status === "processing" || exportStatus?.status === "pending";
    const isCompleted = exportStatus?.status === "completed";
    const isFailed = exportStatus?.status === "failed";
    const isCancelled = exportStatus?.status === "cancelled";
    const hasFile = exportStatus?.hasFile ?? false;
    const canDownload = canExport && isCompleted && hasFile;
    const canDownloadRevocations = canDownload && (exportStatus?.hasRevocationsFile ?? false);
    const canRequestExport = canExport && !isLoading && !isProcessing && !isCompleted;
    const progress = exportStatus?.progress ?? 0;

    return (
        <SettingsCard
            description={t`Download a copy of all your personal data in JSON format (GDPR Article 20 - Right to Data Portability)`}
            title={t`Data export`}
        >
            <CardContent className="space-y-4">
                {isProcessing && (
                    <div className="space-y-2">
                        <div className="flex items-center justify-between text-sm">
                            <span>{exportStatus?.currentStep || t`Processing...`}</span>
                            <span>{progress}%</span>
                        </div>
                        <Progress value={progress}>
                            <ProgressValue />
                        </Progress>
                        <Button className="text-muted-foreground" disabled={isCancelling} onClick={handleCancel} size="sm" variant="ghost">
                            {isCancelling ? t`Cancelling...` : t`Cancel export`}
                        </Button>
                    </div>
                )}

                {isCompleted && exportStatus?.expiresAt && (
                    <div className="text-sm">
                        <p className="font-medium">{t`Export ready!`}</p>
                        <p className="text-muted-foreground mt-1">{t`Expires on ${formatDate(exportStatus.expiresAt, i18n.locale)}`}</p>
                    </div>
                )}

                {isFailed && (
                    <div className="text-destructive text-sm">
                        <p className="font-medium">{t`Export failed`}</p>
                        {exportStatus?.errorMessage && <p className="mt-1">{exportStatus.errorMessage}</p>}
                        {canExport && (
                            <Button className="mt-2" disabled={isRequesting} onClick={handleRequestExport} size="sm" variant="outline">
                                {isRequesting ? t`Requesting...` : t`Retry export`}
                            </Button>
                        )}
                    </div>
                )}

                {isCancelled && (
                    <div className="text-sm">
                        <p className="text-muted-foreground">{t`Previous export was cancelled`}</p>
                    </div>
                )}

                {isCompleted && !hasFile && (
                    <div className="text-destructive text-sm">
                        <p className="font-medium">{t`Export incomplete`}</p>
                        <p className="mt-1">{t`The export file was not generated. Please request a new export.`}</p>
                    </div>
                )}

                <div className="flex flex-wrap gap-2">
                    {canRequestExport && (
                        <Button disabled={isRequesting || isLoading} onClick={handleRequestExport}>
                            {isRequesting ? t`Requesting...` : t`Request data export`}
                        </Button>
                    )}

                    {canDownload && (
                        <Button disabled={isDownloading} focusableWhenDisabled onClick={handleDownload} ref={downloadRef} variant="default">
                            {isDownloading ? t`Preparing...` : t`Download export`}
                        </Button>
                    )}

                    {canDownloadRevocations && (
                        <Button
                            disabled={isDownloadingRevocations}
                            focusableWhenDisabled
                            onClick={handleDownloadRevocations}
                            ref={revocationsRef}
                            variant="outline"
                        >
                            {isDownloadingRevocations ? t`Preparing...` : t`Download removed hosts`}
                        </Button>
                    )}

                    {canExport && isCompleted && (
                        <Button disabled={isRequesting} onClick={handleRequestExport} variant="outline">
                            {t`New export`}
                        </Button>
                    )}
                </div>

                <StatusMessage className="text-sm">
                    {readyLink && readyLink.account === userId ? (
                        <>
                            {t`Your download is ready. If it did not open, use this link:`}{" "}
                            <Button onClick={openReadyLink} size="sm" variant="link">
                                {t`Open the download`}
                            </Button>
                        </>
                    ) : null}
                </StatusMessage>

                {impersonation === "impersonating" && (
                    <p className="text-muted-foreground text-sm">{t`A data export can't be requested or downloaded while impersonating.`}</p>
                )}

                <p className="text-muted-foreground text-xs">
                    {t`Your export will include: profile, settings, conversations, files metadata, prompts, and usage history. The download link expires in 7 days.`}
                </p>
            </CardContent>
        </SettingsCard>
    );
};

export default DataExport;
