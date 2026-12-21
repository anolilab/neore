"use client";

/**
 * A divider above the prompt whose files were put back (`lastRestore` of its checkpoint): the fixed phrase, and the counts
 * when the computer gave them. Only a restore that put files back leaves one (`restored`, `partly_restored`); a refused or
 * interrupted one does not, since nothing was restored.
 */

import type { FC } from "react";

import useRestoreCopy from "./restore-copy";
import type { ListedCheckpoint } from "./restore-plan";
import { restoredFiles } from "./restore-plan";
import useThreadCheckpoint from "./use-thread-checkpoint";

type LastRestore = NonNullable<ListedCheckpoint["lastRestore"]>;

const RestoreDividerLine: FC<{ last: LastRestore }> = ({ last }) => {
    const copy = useRestoreCopy();
    const label = copy.endPhrase(last.phrase);
    const text = last.counts === undefined ? label : `${label} · ${copy.counts(last.counts)}`;

    return (
        <div aria-label={text} className="text-muted-foreground flex items-center gap-3 py-2 text-xs" role="separator">
            <span aria-hidden="true" className="bg-border h-px flex-1" />
            <span aria-hidden="true">{text}</span>
            <span aria-hidden="true" className="bg-border h-px flex-1" />
        </div>
    );
};

/** Nothing for almost every message: the words are read only where a restore left its mark. */
const RestoreDivider: FC<{ messageId: string }> = ({ messageId }) => {
    const { checkpoint } = useThreadCheckpoint(messageId);
    const last = checkpoint?.lastRestore;

    if (!last || !restoredFiles(last.phrase)) {
        return null;
    }

    return <RestoreDividerLine last={last} />;
};

export default RestoreDivider;
