"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Skeleton } from "@neore/ui/components/skeleton";
import { toast } from "sonner";

import { useDecideSkillProposal, useSkillProposal } from "../hooks/use-skill-proposals";
import type { SkillSuggestionContent, SuggestionField } from "../lib/skill-proposal";
import { buildSuggestionDiff, revealHidden } from "../lib/skill-proposal";

const LINE_STYLES = {
    added: "bg-emerald-500/10 px-3 whitespace-pre-wrap break-words",
    removed: "bg-red-500/10 px-3 whitespace-pre-wrap break-words line-through decoration-red-500/40",
    same: "text-muted-foreground px-3 whitespace-pre-wrap break-words",
} as const;

const LINE_MARKERS = { added: "+ ", removed: "− ", same: "  " } as const;

/** One suggestion against the skill as it is now. Its proposer can only read it and take it back. */
const SkillProposalReviewDialog = ({
    onApplied,
    onClose,
    proposalId,
}: {
    /** The suggestion was applied to the skill. */
    onApplied: () => void;
    onClose: () => void;
    proposalId: string;
}) => {
    const { t } = useLingui();
    const { data: proposal, isError } = useSkillProposal(proposalId);
    const { isPending, mutateAsync } = useDecideSkillProposal();

    const fieldLabels: Record<SuggestionField, string> = {
        instructions: t`Instructions`,
        preferredModel: t`Preferred model`,
        reasoningEffort: t`Reasoning effort`,
        searchMode: t`Search mode`,
        tools: t`Tools`,
        variables: t`Variables`,
        voice: t`Voice`,
    };
    const lineLabels = { added: t`Added:`, removed: t`Removed:` };

    const decide = async (decision: "accept" | "reject" | "withdraw") => {
        try {
            const { status } = await mutateAsync({ decision, proposalId: proposalId as never });
            const outcomes = {
                accepted: t`Suggestion applied`,
                expired: t`This suggestion has expired.`,
                rejected: t`Suggestion rejected`,
                stale: t`The skill changed since this was suggested. Ask for a new suggestion.`,
                void: t`The skill no longer takes suggestions.`,
                withdrawn: t`Suggestion withdrawn`,
            };

            toast(outcomes[status]);

            if (status === "accepted") {
                onApplied();
            }

            onClose();
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : t`Something went wrong. Try again.`);
        }
    };

    const suggestion = proposal?.suggestion as SkillSuggestionContent | undefined;
    const diff = proposal?.current && suggestion ? buildSuggestionDiff(proposal.current as SkillSuggestionContent, suggestion) : undefined;
    const note = suggestion?.note === undefined ? undefined : revealHidden(suggestion.note);
    const hidden = (diff?.hidden ?? 0) + (note?.count ?? 0);
    const isPendingSuggestion = proposal?.status === "pending";

    return (
        <Dialog onOpenChange={(open) => !open && onClose()} open>
            <DialogContent className="max-w-2xl">
                <DialogHeader>
                    <DialogTitle>{t`Suggested change`}</DialogTitle>
                    <DialogDescription>{proposal?.current?.name ?? t`A skill`}</DialogDescription>
                </DialogHeader>
                <DialogPanel className="max-h-[65vh] min-h-0 flex-1 space-y-3 overflow-y-auto">
                    {!proposal && !isError && <Skeleton className="h-32 w-full" />}
                    {isError && <p className="text-muted-foreground text-sm" role="alert">{t`The suggestion could not be loaded.`}</p>}
                    {proposal?.stale && (
                        <p className="text-destructive text-sm" role="alert">
                            {t`The skill changed since this was suggested, so it can no longer be applied.`}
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
                        <ul aria-label={t`Suggested changes`} className="space-y-3">
                            {diff.changes.map((change) => (
                                <li className="border-border/50 rounded-lg border text-xs" key={change.field}>
                                    <p className="border-border/50 border-b px-3 py-1.5 font-medium">{fieldLabels[change.field]}</p>
                                    <div className="max-h-60 overflow-auto font-mono">
                                        {change.lines.map((line, index) => (
                                            // Lines are positional; the diff is rebuilt, never reordered.
                                            <div className={LINE_STYLES[line.kind]} key={index}>
                                                <span aria-hidden="true">{LINE_MARKERS[line.kind]}</span>
                                                {line.kind !== "same" && <span className="sr-only">{lineLabels[line.kind]} </span>}
                                                {line.text}
                                            </div>
                                        ))}
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </DialogPanel>
                <DialogFooter className="border-border/50 border-t" variant="bare">
                    <Button onClick={onClose} variant="ghost">
                        {t`Close`}
                    </Button>
                    {isPendingSuggestion && proposal.isMine && (
                        <Button disabled={isPending} onClick={async () => await decide("withdraw")} variant="outline">
                            {t`Withdraw`}
                        </Button>
                    )}
                    {proposal?.canDecide && (
                        <>
                            <Button disabled={isPending} onClick={async () => await decide("reject")} variant="outline">
                                {t`Reject`}
                            </Button>
                            <Button disabled={isPending || proposal.stale} onClick={async () => await decide("accept")}>
                                {t`Accept`}
                            </Button>
                        </>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default SkillProposalReviewDialog;
