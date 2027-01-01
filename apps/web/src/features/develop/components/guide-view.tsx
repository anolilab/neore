"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";

import type { LineRange } from "../lib/guide";
import { TOUCH } from "../lib/touch";

export interface GuideStopView {
    explanation: string;
    files: { path: string; ranges: LineRange[] }[];
    id: string;
    kind: "core" | "dependent" | "mechanical" | "uncovered";
    title: string;
}

export type GuideProposalView =
    | {
          body: string;
          id: string;
          kind: "comment";
          line: number;
          path: string;
          side: "new" | "old";
          startLine: number | null;
          status: "applied" | "dismissed" | "proposed";
      }
    | { id: string; kind: "label"; name: string; reason: string; status: "applied" | "dismissed" | "proposed" };

/**
 * What the guide suggests. Nothing here is posted: applying a comment adds it to the review draft, which the person
 * still submits; a label is only a suggestion to make on the host.
 */
export const GuideProposals = ({
    busy,
    hostLabel,
    onApply,
    onDismiss,
    proposals,
}: {
    busy: boolean;
    hostLabel: string;
    onApply: (id: string) => void;
    onDismiss: (id: string) => void;
    proposals: ReadonlyArray<GuideProposalView>;
}) => {
    const { t } = useLingui();
    const statusLabels = { applied: t`Added to your review`, dismissed: t`Dismissed`, proposed: undefined };

    return (
        <ul aria-label={t`Suggestions`} className="space-y-2">
            {proposals.map((proposal) => (
                <li className="surface-raised space-y-2 rounded-xl p-4" key={proposal.id}>
                    {proposal.kind === "comment" ? (
                        <>
                            <p className="font-mono text-xs break-words">
                                {proposal.path}:{proposal.startLine === null ? proposal.line : `${String(proposal.startLine)}–${String(proposal.line)}`}{" "}
                                {proposal.side === "old" && <span className="text-muted-foreground">{t`(old side)`}</span>}
                            </p>
                            <p className="text-sm break-words whitespace-pre-wrap">{proposal.body}</p>
                        </>
                    ) : (
                        <>
                            <p className="text-sm">
                                {t`Label`} <Badge variant="outline">{proposal.name}</Badge>
                            </p>
                            {proposal.reason !== "" && <p className="text-sm break-words whitespace-pre-wrap">{proposal.reason}</p>}
                            <p className="text-muted-foreground text-xs">{t`A suggestion only. Add the label on ${hostLabel} yourself if you agree.`}</p>
                        </>
                    )}
                    {statusLabels[proposal.status] === undefined ? (
                        <div className="flex gap-2">
                            {proposal.kind === "comment" && (
                                <Button className={TOUCH} disabled={busy} onClick={() => onApply(proposal.id)} size="sm" type="button" variant="outline">
                                    {t`Add to my review`}
                                </Button>
                            )}
                            <Button className={TOUCH} disabled={busy} onClick={() => onDismiss(proposal.id)} size="sm" type="button" variant="ghost">
                                {t`Dismiss`}
                            </Button>
                        </div>
                    ) : (
                        <p className="text-muted-foreground text-xs">{statusLabels[proposal.status]}</p>
                    )}
                </li>
            ))}
        </ul>
    );
};
