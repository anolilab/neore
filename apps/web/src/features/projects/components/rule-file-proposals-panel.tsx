"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { useState } from "react";

import { useRuleFileProposals } from "../hooks/use-rule-file-proposals";
import RuleFileProposalReviewDialog from "./rule-file-proposal-review-dialog";

/** The suggestions of a project's rule files: what waits for the owner, or the caller's own. Nothing when there is none. */
const RuleFileProposalsPanel = ({ onApplied, projectId }: { onApplied: () => void; projectId: string }) => {
    const { i18n, t } = useLingui();
    const { data: proposals, isError } = useRuleFileProposals(projectId);
    const [reviewing, setReviewing] = useState<string | null>(null);

    if (isError) {
        return (
            <p className="text-muted-foreground text-sm" role="alert">
                {t`The suggestions could not be loaded.`}
            </p>
        );
    }

    if (!proposals || proposals.length === 0) {
        return null;
    }

    const statuses = {
        accepted: t`Accepted`,
        expired: t`Expired`,
        pending: t`Waiting`,
        rejected: t`Rejected`,
        stale: t`Out of date`,
        void: t`No longer wanted`,
        withdrawn: t`Withdrawn`,
    };
    const operations = { add: t`New file`, remove: t`Removal`, replace: t`Change` };

    return (
        <div className="space-y-1">
            <h4 className="text-sm font-medium">{t`Suggestions`}</h4>
            <ul className="divide-y">
                {proposals.map((proposal) => {
                    const who = proposal.isMine ? t`By you` : (proposal.proposerName ?? t`By another member`);
                    const what = proposal.fileTitle ?? operations[proposal.op];

                    return (
                        <li className="flex items-center justify-between gap-3 py-2" key={proposal.id}>
                            <div className="min-w-0">
                                <p className="truncate text-sm">
                                    {operations[proposal.op]}
                                    {proposal.fileTitle !== undefined && ` · ${proposal.fileTitle}`}
                                </p>
                                <p className="text-muted-foreground text-xs">
                                    {who} · {formatDateTime(proposal.createdAt, i18n.locale)}
                                </p>
                            </div>
                            <div className="flex items-center gap-2">
                                <Badge variant="outline">{statuses[proposal.status]}</Badge>
                                <Button
                                    aria-label={proposal.canDecide ? t`Review ${what}` : t`View ${what}`}
                                    onClick={() => setReviewing(proposal.id)}
                                    size="sm"
                                    type="button"
                                    variant="outline"
                                >
                                    {proposal.canDecide ? t`Review` : t`View`}
                                </Button>
                            </div>
                        </li>
                    );
                })}
            </ul>
            {reviewing !== null && <RuleFileProposalReviewDialog onApplied={onApplied} onClose={() => setReviewing(null)} proposalId={reviewing} />}
        </div>
    );
};

export default RuleFileProposalsPanel;
