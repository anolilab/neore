"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Skeleton } from "@neore/ui/components/skeleton";
import { toast } from "sonner";

import ReviewDiff from "@/components/review-diff";
import { revealHidden } from "@/lib/reveal-hidden";

import { useDecideRuleFileProposal, useRuleFileProposal } from "../hooks/use-rule-file-proposals";
import { useStillShown } from "../hooks/use-still-shown";
import type { RuleFilePart, SuggestedRuleFile } from "../lib/rule-file-proposal";
import { buildRuleFileDiff } from "../lib/rule-file-proposal";

/** One suggestion against its file as it is now. Its proposer can only read it and take it back. */
const RuleFileProposalReviewDialog = ({ onApplied, onClose, proposalId }: { onApplied: () => void; onClose: () => void; proposalId: string }) => {
    const { t } = useLingui();
    const { data: proposal, isError } = useRuleFileProposal(proposalId);
    const { isPending, mutateAsync } = useDecideRuleFileProposal();
    const partLabels: Record<RuleFilePart, string> = {
        content: t`Instructions`,
        description: t`When to read it`,
        mode: t`Applies`,
        patterns: t`File patterns`,
        title: t`Name`,
    };
    const suggestion = proposal?.suggestion as { file?: SuggestedRuleFile; note?: string } | undefined;
    const diff =
        proposal && suggestion
            ? buildRuleFileDiff(proposal.current as SuggestedRuleFile | undefined, suggestion.file, {
                  always: t`Always`,
                  auto: t`When needed`,
                  glob: t`When files match`,
              })
            : undefined;
    const note = suggestion?.note === undefined ? undefined : revealHidden(suggestion.note);
    const hidden = (diff?.hidden ?? 0) + (note?.count ?? 0);
    const shown = useStillShown();

    const decide = async (decision: "accept" | "reject" | "withdraw") => {
        try {
            const { status } = await mutateAsync({ decision, proposalId: proposalId as Id<"contentProposals"> });
            const outcomes = {
                accepted: t`Suggestion applied`,
                expired: t`This suggestion has expired.`,
                rejected: t`Suggestion rejected`,
                stale: t`The file changed since this was suggested. Ask for a new suggestion.`,
                void: t`The project no longer takes this suggestion.`,
                withdrawn: t`Suggestion withdrawn`,
            };

            toast(outcomes[status]);

            if (status === "accepted") {
                onApplied();
            }

            if (shown.current) {
                onClose();
            }
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : t`Something went wrong. Try again.`);
        }
    };

    return (
        <Dialog onOpenChange={(open) => !open && onClose()} open>
            <DialogContent className="max-w-2xl">
                <DialogHeader>
                    <DialogTitle>{proposal?.op === "remove" ? t`Suggested removal` : t`Suggested change`}</DialogTitle>
                </DialogHeader>
                <DialogPanel className="max-h-[65vh] min-h-0 flex-1 space-y-3 overflow-y-auto">
                    {!proposal && !isError && <Skeleton className="h-32 w-full" />}
                    {isError && <p className="text-muted-foreground text-sm" role="alert">{t`The suggestion could not be loaded.`}</p>}
                    {proposal?.stale && (
                        <p className="text-destructive text-sm" role="alert">
                            {t`The file changed since this was suggested, so it can no longer be applied.`}
                        </p>
                    )}
                    {hidden > 0 && (
                        <p className="text-destructive text-sm" role="alert">
                            {t`This suggestion contains invisible characters, written out below as ⟨U+…⟩. Check them before you accept.`}
                        </p>
                    )}
                    {note !== undefined && <p className="text-sm whitespace-pre-wrap">{note.text}</p>}
                    {proposal && !suggestion && <p className="text-muted-foreground text-sm">{t`The suggested text is no longer kept.`}</p>}
                    {diff && (
                        <ReviewDiff
                            label={t`Suggested changes`}
                            parts={diff.changes.map((change) => {
                                return { key: change.field, label: partLabels[change.field], lines: change.lines };
                            })}
                        />
                    )}
                </DialogPanel>
                <DialogFooter className="border-border/50 border-t" variant="bare">
                    <Button onClick={onClose} type="button" variant="ghost">
                        {t`Close`}
                    </Button>
                    {proposal?.status === "pending" && proposal.isMine && (
                        <Button disabled={isPending} onClick={async () => await decide("withdraw")} type="button" variant="outline">
                            {t`Withdraw`}
                        </Button>
                    )}
                    {proposal?.canDecide && (
                        <>
                            <Button disabled={isPending} onClick={async () => await decide("reject")} type="button" variant="outline">
                                {t`Reject`}
                            </Button>
                            <DialogAction
                                disabled={isPending || proposal.stale}
                                onClick={async () => await decide("accept")}
                                shortcut="mod-enter"
                                type="button"
                            >
                                {t`Accept`}
                            </DialogAction>
                        </>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default RuleFileProposalReviewDialog;
