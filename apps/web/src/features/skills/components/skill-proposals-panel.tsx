"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Skeleton } from "@neore/ui/components/skeleton";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { useState } from "react";

import { useSkillProposals } from "../hooks/use-skill-proposals";
import SkillProposalReviewDialog from "./skill-proposal-review-dialog";

/** A skill's suggestions: what waits for a decision, or the caller's own. */
const SkillProposalsPanel = ({
    onApplied,
    onClose,
    skillId,
    skillName,
}: {
    onApplied: () => void;
    onClose: () => void;
    skillId: string;
    skillName: string;
}) => {
    const { i18n, t } = useLingui();
    const { data: proposals, isError } = useSkillProposals(skillId);
    const [reviewing, setReviewing] = useState<string | null>(null);
    const statuses = {
        accepted: t`Accepted`,
        expired: t`Expired`,
        pending: t`Waiting`,
        rejected: t`Rejected`,
        stale: t`Out of date`,
        void: t`No longer wanted`,
        withdrawn: t`Withdrawn`,
    };

    return (
        <Dialog onOpenChange={(open) => !open && onClose()} open>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{t`Suggestions`}</DialogTitle>
                    <DialogDescription>{skillName}</DialogDescription>
                </DialogHeader>
                <DialogPanel className="max-h-[65vh] min-h-0 flex-1 overflow-y-auto">
                    {!proposals && !isError && <Skeleton className="h-16 w-full" />}
                    {isError && <p className="text-muted-foreground text-sm" role="alert">{t`The suggestions could not be loaded.`}</p>}
                    {proposals?.length === 0 && <p className="text-muted-foreground text-sm">{t`No suggestions.`}</p>}
                    <ul className="divide-y">
                        {proposals?.map((proposal) => {
                            const who = proposal.isMine ? t`By you` : (proposal.proposerName ?? t`By another member`);

                            return (
                                <li className="flex items-center justify-between gap-3 py-2" key={proposal.id}>
                                    <div className="min-w-0">
                                        <p className="truncate text-sm font-medium">{who}</p>
                                        <p className="text-muted-foreground text-xs">{formatDateTime(proposal.createdAt, i18n.locale)}</p>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <Badge variant="outline">{statuses[proposal.status]}</Badge>
                                        <Button onClick={() => setReviewing(proposal.id)} size="sm" variant="outline">
                                            {proposal.canDecide ? t`Review` : t`View`}
                                        </Button>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </DialogPanel>
                {reviewing !== null && <SkillProposalReviewDialog onApplied={onApplied} onClose={() => setReviewing(null)} proposalId={reviewing} />}
            </DialogContent>
        </Dialog>
    );
};

export default SkillProposalsPanel;
