"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { ReactNode } from "react";

import type { ReviewPart } from "../lib/part-fold";
import { TOUCH } from "../lib/touch";
import type { CodeSource } from "../lib/use-code-source";
import type { FileEntry } from "../lib/use-reviewed-files";
import { fileKeyOf } from "../lib/use-reviewed-files";
import AskAboutFileButton from "./ask-about-file-button";
import DiffView from "./diff-view";
import ReviewDiff from "./review-diff";

const NONE_THREADS: never[] = [];
const NONE_DRAFTS: never[] = [];

/** The file's name, its size, and the way to the Files tab. */
const FileHeader = ({ file, source: { onOpenFile, patchSha, showDiff } }: { file: FileEntry; source: CodeSource }) => {
    const { t } = useLingui();

    return (
        <div className="border-border/50 flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 text-xs">
            <span className="min-w-32 flex-1 truncate font-mono" data-review-file-target="" tabIndex={-1}>
                {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
            </span>
            <span className="text-success-foreground font-mono">+{file.additions}</span>
            <span className="text-destructive font-mono">−{file.deletions}</span>
            <Button className={`h-auto px-1 py-0.5 text-xs ${TOUCH}`} onClick={() => onOpenFile(file.path)} type="button" variant="link">
                {t`Open in Files`}
            </Button>
            {showDiff && <AskAboutFileButton file={file} sha={patchSha} />}
        </div>
    );
};

/**
 * One file's diff, whole or only the hunks `part` names, or the words that say why there is none. `threads: false` leaves the host's threads to
 * the row that holds their conversation.
 */
export const FileDiff = ({ file, part, source, threads = true }: { file: FileEntry; part?: ReviewPart; source: CodeSource; threads?: boolean }) => {
    const { t } = useLingui();

    if (!source.showDiff) {
        return <p className="text-muted-foreground px-4 py-3 text-xs">{t`Diffs are not available from this host.`}</p>;
    }

    if (file.patch === null) {
        return <p className="text-muted-foreground px-4 py-3 text-xs">{t`The host sent no diff for this file (binary, or too large for it).`}</p>;
    }

    if (file.patch === "") {
        return <p className="text-muted-foreground px-4 py-3 text-xs">{t`No lines changed: the file is empty, or it was only renamed.`}</p>;
    }

    if (!source.reviewable) {
        return (
            <DiffView
                baseBranch={source.baseBranch}
                baseSha={source.baseSha}
                headSha={source.headSha}
                isSideBySide={source.isSideBySide}
                patch={file.patch}
                patchBase={source.patchBase}
                patchBaseSha={source.patchBaseSha}
                patchSha={source.patchSha}
                path={file.path}
                pullUrl={source.pullUrl}
                stale={source.stale}
            />
        );
    }

    const key = fileKeyOf(file);

    return (
        <ReviewDiff
            address={source.address}
            baseBranch={source.baseBranch}
            baseSha={source.baseSha}
            capabilities={source.capabilities}
            draftComments={source.draftsByKey.get(key) ?? NONE_DRAFTS}
            draftCommitId={source.draftCommitId}
            filesPage={source.pageOf.get(key) ?? 1}
            fileText={source.fileText}
            headSha={source.headSha}
            hostLabel={source.hostLabel}
            isSideBySide={source.isSideBySide}
            locked={source.locked}
            {...(part !== undefined && { part })}
            patch={file.patch}
            patchBase={source.patchBase}
            patchBaseSha={source.patchBaseSha}
            patchSha={source.patchSha}
            path={file.path}
            pullUrl={source.pullUrl}
            reviewCommitId={source.reviewCommitId}
            stale={source.stale}
            threads={threads ? (source.threadsByKey.get(key) ?? NONE_THREADS) : NONE_THREADS}
        />
    );
};

/**
 * A file as a card: its header, and, when `shows` is set, its diff (whole, or only the hunks `part` names). Whatever else the page says about
 * the file goes in as children, under the diff.
 */
const FilePart = ({
    children,
    file,
    part,
    shows = true,
    source,
    threads,
}: {
    children?: ReactNode;
    file: FileEntry;
    part?: ReviewPart;
    shows?: boolean;
    source: CodeSource;
    threads?: boolean;
}) => (
    <div className="surface-raised overflow-hidden rounded-xl" data-review-file="">
        <FileHeader file={file} source={source} />
        {shows && (
            <div className="bg-[var(--surface-code)] outline-none" data-review-panel="" tabIndex={-1}>
                <FileDiff file={file} source={source} {...(part !== undefined && { part })} {...(threads !== undefined && { threads })} />
            </div>
        )}
        {children}
    </div>
);

export default FilePart;
