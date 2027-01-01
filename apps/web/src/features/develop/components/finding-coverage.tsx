"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { QuestionIcon } from "@phosphor-icons/react";
import { useId, useState } from "react";

import type { Coverage, UnreadState } from "../lib/findings";

const shortSha = (sha: string): string => sha.slice(0, 7);

/** The three sources of the findings, named for a sentence that says which of them could not be read in full. */
export const useSourceNames = (): Record<"discussions" | "store" | "threads", string> => {
    const { t } = useLingui();

    return { discussions: t`the comments on the whole change`, store: t`Neore's findings`, threads: t`the review threads` };
};

const Newer = ({ onOpenGuide }: { onOpenGuide: () => void }) => {
    const { t } = useLingui();

    return (
        <span className="flex flex-wrap items-center gap-x-2">
            {t`The change has newer commits since.`}
            <Button className="h-auto px-1 py-0.5" onClick={onOpenGuide} type="button" variant="link">
                {t`Read it again in the guide`}
            </Button>
        </span>
    );
};

/**
 * The line above the shelves: how much of the change Neore's last reading covered, counted from what was sent to it, and what is not
 * known. Nothing here is a count that was not told: a reading from a computer says which files it read is not known.
 */
const FindingCoverage = ({
    coverage,
    generating,
    hostLabel,
    onOpenGuide,
    requestNoun,
}: {
    coverage: Coverage;
    /** The guide is being written right now. */
    generating: boolean;
    hostLabel: string;
    onOpenGuide: () => void;
    requestNoun: string;
}) => {
    const { t } = useLingui();
    const listId = useId();
    const [open, setOpen] = useState(false);

    if (generating) {
        return (
            <p className="text-muted-foreground flex items-center gap-2 text-sm" role="status">
                <QuestionIcon aria-hidden className="size-4 shrink-0" />
                {t`Neore is reading the change…`}
            </p>
        );
    }

    if (coverage.kind === "none") {
        return (
            <div className="surface-raised flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-4 py-3 text-sm">
                <QuestionIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
                <p className="min-w-0 flex-1">{t`Neore has not read this ${requestNoun} yet.`}</p>
                <Button onClick={onOpenGuide} type="button" variant="outline">
                    {t`Go to the guide`}
                </Button>
            </div>
        );
    }

    if (coverage.kind === "computer") {
        return (
            <div className="surface-raised space-y-1 rounded-xl px-4 py-3 text-sm">
                <p className="flex items-center gap-2">
                    <QuestionIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
                    {t`Your computer's agent read this up to commit ${shortSha(coverage.sha)}. Which files it read is not known.`}
                </p>
                {coverage.newer && (
                    <p className="text-muted-foreground ps-6">
                        <Newer onOpenGuide={onOpenGuide} />
                    </p>
                )}
            </div>
        );
    }

    const reasons: Record<UnreadState, string> = {
        cut: t`Only its beginning was read`,
        mechanical: t`Lockfile or generated file, left out on purpose`,
        no_diff: t`No text diff from the host`,
        not_sent: t`Not read, the change is too large`,
    };

    const { files, hidden, notListed, notRead, read, sha, total } = coverage;
    const sha7 = shortSha(sha);
    const sentence =
        notRead === 0
            ? t`${plural(total, { one: "The # file was read", other: "All # files were read" })}, up to commit ${sha7}.`
            : [
                  t`${read} of ${plural(total, { one: "# file was read", other: "# files were read" })}, up to commit ${sha7}.`,
                  t({ message: plural(notRead, { one: "# was not.", other: "# were not." }) }),
              ].join(" ");

    return (
        <div className="surface-raised space-y-2 rounded-xl px-4 py-3 text-sm">
            <div className="flex items-start gap-2">
                <QuestionIcon aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
                <p className="min-w-0">
                    {sentence}{" "}
                    {notRead > 0 && (
                        <Button
                            aria-controls={listId}
                            aria-expanded={open}
                            className="h-auto px-1 py-0.5"
                            onClick={() => setOpen(!open)}
                            type="button"
                            variant="link"
                        >
                            {open ? t`Hide them` : t`Which ones?`}
                        </Button>
                    )}
                </p>
            </div>
            {open && (
                <ul className="space-y-1 ps-6 text-xs" id={listId}>
                    {files.map((file) => (
                        <li className="flex flex-wrap gap-x-3" key={file.path}>
                            <span className="font-mono break-all">{file.path}</span>
                            <span className="text-muted-foreground">{reasons[file.state]}</span>
                        </li>
                    ))}
                    {hidden > 0 && <li className="text-muted-foreground">{t`and ${hidden} more`}</li>}
                    {notListed > 0 && <li className="text-muted-foreground">{t`${notListed} more are not listed by ${hostLabel}`}</li>}
                </ul>
            )}
            {coverage.newer && (
                <p className="text-muted-foreground ps-6">
                    <Newer onOpenGuide={onOpenGuide} />
                </p>
            )}
        </div>
    );
};

export default FindingCoverage;
