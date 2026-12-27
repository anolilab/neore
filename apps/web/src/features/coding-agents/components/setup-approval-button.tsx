"use client";

/**
 * "Approve setup" on a run whose repository setup (`.neore/setup`) was skipped because that exact script was not
 * approved. It records the approval for the repository and the commit, which the whole checkout is part of, so a run on it executes setup; the run it
 * is shown on has already started its agent without setup and is not changed.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { CircleNotchIcon, ShieldCheckIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { showError, showSuccess } from "@/lib/toast";

/** The script id as the run log prints it, shortened for reading. */
const SHORT_ID_LENGTH = 12;

interface SetupApprovalButtonProps {
    approval: { repoUrl: string; setupSha: string } | null;
    runId: Id<"codingAgentRuns">;
}

const SetupApprovalButton: FC<SetupApprovalButtonProps> = ({ approval, runId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    // The confirmation is kept here, not read from the request: approving clears the run's request, so the live query
    // hands this component `null` the moment the approval lands.
    const [approvedId, setApprovedId] = useState<string | null>(null);
    const approve = useMutation(crpc.coding_agents.functions.approveRepoSetup.mutationOptions());

    if (approvedId !== null) {
        const shortId = approvedId;

        return (
            <span className="text-muted-foreground text-xs" role="status">
                {t`Commit ${shortId} approved. Start a new run to use it; this run has already started without setup.`}
            </span>
        );
    }

    if (!approval) {
        return null;
    }

    const { repoUrl, setupSha } = approval;
    const shortId = setupSha.slice(0, SHORT_ID_LENGTH);

    const submit = () => {
        approve.mutate(
            { repoUrl, runId, setupSha },
            {
                onError: (error: unknown) => showError(error instanceof Error ? error : t`Could not approve the setup script.`),
                onSuccess: () => {
                    setApprovedId(shortId);
                    showSuccess(t`Setup approved — start a new run to use it`);
                },
            },
        );
    };

    return (
        <>
            <span className="text-muted-foreground text-xs">{t`Setup was skipped: commit ${shortId} is not approved to run its setup script.`}</span>
            <Button disabled={approve.isPending} onClick={submit} size="sm" variant="outline">
                {approve.isPending ? (
                    <CircleNotchIcon aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                ) : (
                    <ShieldCheckIcon aria-hidden="true" />
                )}
                {t`Approve setup`}
            </Button>
        </>
    );
};

export default SetupApprovalButton;
