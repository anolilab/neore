"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ShieldSlashIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import { repoLabel } from "@/features/projects/lib/repositories";
import { useCRPC } from "@/lib/lunora/crpc";

/** The commit id as the run's setup card shows it. */
const SHORT_ID_LENGTH = 12;

/**
 * The repository setups (`.neore/setup`) this account approved to run in a coding-agent sandbox, one per repository and
 * commit, each with a control to withdraw it. A withdrawal applies to runs that start afterwards.
 */
const SetupApprovalsSettings: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { data: approvals } = useQuery(crpc.coding_agents.functions.listSetupApprovals.queryOptions({}));
    const revoke = useMutation(
        crpc.coding_agents.functions.revokeRepoSetup.mutationOptions({
            onError: () => {
                toast.error(t`Failed to revoke the approval`);
            },
            onSuccess: () => {
                void queryClient.invalidateQueries({ queryKey: crpc.coding_agents.functions.listSetupApprovals.queryKey({}) });
                toast.success(t`Approval revoked`);
            },
        }),
    );
    const newestFirst = [...(approvals ?? [])].toSorted((left, right) => right.approvedAt - left.approvedAt);

    return (
        <SettingsCard
            description={t`Repository setups you approved a coding agent to run. Revoking applies to runs that start later, not to one already running.`}
            title={t`Approved repository setups`}
        >
            {newestFirst.length === 0 ? (
                <p className="text-muted-foreground py-3 text-sm">{t`No repository setups are approved.`}</p>
            ) : (
                <ul className="divide-border/50 divide-y">
                    {newestFirst.map((approval) => {
                        const label = repoLabel(approval.repoUrl);
                        const shortId = approval.setupSha.slice(0, SHORT_ID_LENGTH);

                        return (
                            <li className="flex items-center justify-between gap-3 py-3" key={`${approval.repoUrl}#${approval.setupSha}`}>
                                <div className="min-w-0">
                                    <p className="truncate text-sm font-medium">{label}</p>
                                    <p className="text-muted-foreground font-mono text-xs">{shortId}</p>
                                </div>
                                <Button
                                    aria-label={t`Revoke approval for ${label} at ${shortId}`}
                                    disabled={revoke.isPending}
                                    onClick={() => revoke.mutate({ repoUrl: approval.repoUrl, setupSha: approval.setupSha })}
                                    size="sm"
                                    variant="outline"
                                >
                                    <ShieldSlashIcon aria-hidden="true" />
                                    {t`Revoke`}
                                </Button>
                            </li>
                        );
                    })}
                </ul>
            )}
        </SettingsCard>
    );
};

export default SetupApprovalsSettings;
