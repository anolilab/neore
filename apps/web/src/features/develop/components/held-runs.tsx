"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { useState } from "react";

import { safeExternalUrl } from "../lib/format";
import { useHeldRuns } from "../lib/use-conversation";
import type { PullRequestAddress } from "../lib/use-develop";
import { useReviewMessages } from "../lib/use-review-messages";
import FailureNotice from "./failure-notice";

const SHORT_SHA_CHARS = 7;

/** Runs of the head commit the host holds back, usually a first change from a fork, and a way to let each start. */
const HeldRuns = ({ address, headSha, hostLabel }: { address: PullRequestAddress; headSha: string; hostLabel: string }) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const { approve, runs } = useHeldRuns(address, headSha, true);
    // The commit shown when the person asked: the page can move to a newer one under the open dialog, and the host then refuses.
    const [target, setTarget] = useState<{ headSha: string; id: string; name: string } | null>(null);
    const [outcomeOf, setOutcome] = useState<{ failed: boolean; headSha: string; text: string } | null>(null);

    if (runs.data !== undefined && runs.data.status !== "ok") {
        return <FailureNotice label={hostLabel} status={runs.data.status} />;
    }

    const held = runs.data?.runs ?? [];
    // A run allowed for an earlier commit is no news about the one shown now; a refusal, which may be about that very change, is.
    const feedback = outcomeOf?.failed === true || outcomeOf?.headSha === headSha ? outcomeOf : null;
    const commit = headSha.slice(0, SHORT_SHA_CHARS);
    const targetCommit = target?.headSha.slice(0, SHORT_SHA_CHARS) ?? "";

    const start = async () => {
        if (target === null) {
            return;
        }

        const { headSha: asked, id, name } = target;

        setTarget(null);
        setOutcome(null);

        const outcome = await approve.mutateAsync({ headSha: asked, runId: id }).catch(() => {
            return { status: "failed" };
        });

        setOutcome(
            outcome.status === "ok"
                ? { failed: false, headSha: asked, text: t`${name} was allowed to run.` }
                : { failed: true, headSha: asked, text: messages.write(outcome) },
        );
    };

    return (
        <>
            {held.length > 0 && (
                <section aria-labelledby="develop-held-runs" className="surface-raised overflow-hidden rounded-xl">
                    <div className="border-border/50 space-y-1 border-b px-4 py-3">
                        <h3 className="text-sm font-medium" id="develop-held-runs">
                            {t({ message: plural(held.length, { one: "# run is waiting for approval", other: "# runs are waiting for approval" }) })}
                        </h3>
                        <p className="text-muted-foreground text-xs">
                            {t`A run uses the code of this change at commit ${commit}. Read the changed files, workflow files above all, before you let it start.`}
                        </p>
                    </div>
                    <ul>
                        {held.map((run) => {
                            const href = safeExternalUrl(run.url);

                            return (
                                <li className="border-border/50 flex items-center gap-3 border-b px-4 py-2.5 text-sm last:border-b-0" key={run.id}>
                                    {href ? (
                                        <a className="min-w-0 flex-1 truncate hover:underline" href={href} rel="noopener noreferrer" target="_blank">
                                            {run.name}
                                        </a>
                                    ) : (
                                        <span className="min-w-0 flex-1 truncate">{run.name}</span>
                                    )}
                                    <Button
                                        aria-label={t`Let it run: ${run.name}`}
                                        disabled={approve.isPending}
                                        onClick={() => setTarget({ headSha, id: run.id, name: run.name })}
                                        size="sm"
                                        variant="outline"
                                    >
                                        {t`Let it run`}
                                    </Button>
                                </li>
                            );
                        })}
                    </ul>
                </section>
            )}
            {/* Always in the page, so its text is announced when it comes. */}
            <p className="text-sm" role="status">
                {feedback?.failed === false && feedback.text}
            </p>
            {feedback?.failed === true && (
                <p className="text-destructive text-sm" role="alert">
                    {feedback.text}
                </p>
            )}
            <ConfirmDialog
                className="ph-no-capture"
                confirmLabel={t`Let it run`}
                confirmShortcut="mod-enter"
                description={t`The code of commit ${targetCommit} runs on the repository's runners.`}
                onConfirm={start}
                onOpenChange={(open) => {
                    if (!open) {
                        setTarget(null);
                    }
                }}
                open={target !== null}
                title={t`Let ${target?.name ?? ""} run?`}
            />
        </>
    );
};

export default HeldRuns;
