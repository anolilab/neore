"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";

import type { Row } from "../lib/findings";
import { shortSha } from "../lib/format";
import { hunkOfLine } from "../lib/guide-steps";
import type { PullRequestAddress } from "../lib/use-develop";
import type { FileTextReader } from "../lib/use-file-text";
import type { FileEntry } from "../lib/use-reviewed-files";
import { fileKeyOf } from "../lib/use-reviewed-files";
import type { DraftCommentEntry } from "./review-diff";
import ReviewDiff from "./review-diff";

/** What the code of a finding is drawn from: the whole patches of the change, read once for the tab. */
export interface CodeSource {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string | undefined;
    capabilities: HostCapabilityReportInput;
    draftCommitId: string;
    /** The comments of the review being written, by file: one added here shows under its line. */
    draftsByKey: ReadonlyMap<string, DraftCommentEntry[]>;
    filesByPath: ReadonlyMap<string, FileEntry>;
    /** The files are still being read, or the read failed. */
    filesState: "failed" | "loaded" | "loading";
    fileText: FileTextReader;
    headSha: string;
    hostLabel: string;
    isSideBySide: boolean;
    locked: boolean;
    onOpenFile: (path: string) => void;
    pageOf: ReadonlyMap<string, number>;
    patchBase: string;
    patchBaseSha: string | undefined;
    /** The commit the patches on screen were requested for. */
    patchSha: string;
    pullUrl: string;
    reviewable: boolean;
    reviewCommitId: string | undefined;
    showDiff: boolean;
    stale: boolean;
}

const NO_THREADS: never[] = [];

/**
 * The code around a finding's line: the file's whole patch, of which only the hunk that holds the line is open, and nothing that hangs off the
 * whole file, so no comment box or thread is drawn twice (the conversation of a thread is in the row, not in its code). Where the code is not
 * the commit the finding was read at, or the patch does not show the line, nothing is drawn and the row says why.
 */
const FindingCode = ({ row, source }: { row: Row; source: CodeSource }) => {
    const { t } = useLingui();
    const { line, path, side } = row.place;

    if (path === null || line === null || side === null) {
        return null;
    }

    const toFiles = (
        <Button className="h-auto px-1 py-0.5 text-xs" onClick={() => source.onOpenFile(path)} type="button" variant="link">
            {t`Open in Files`}
        </Button>
    );
    const said = (text: string) => (
        <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
            {text}
            {toFiles}
        </p>
    );

    if (!source.showDiff || !source.reviewable) {
        return said(t`The code is shown on the Files tab.`);
    }

    const file = source.filesByPath.get(path);

    if (file === undefined && source.filesState === "loading") {
        return <Skeleton aria-label={t`Loading the code`} className="h-24 w-full rounded-xl" role="status" />;
    }

    if (file === undefined && source.filesState === "failed") {
        return said(t`The code could not be read from ${source.hostLabel}.`);
    }

    if (file === undefined || file.patch === null || file.patch === "") {
        return said(t`${source.hostLabel} sent no diff for this file.`);
    }

    if (row.thread?.isOutdated === true) {
        return said(t`The code this comment was written on has changed since.`);
    }

    const readAt = row.finding?.lastReadSha;

    if (readAt !== undefined && readAt !== source.patchSha) {
        const sha = shortSha(readAt);

        return said(t`The code loaded is of another commit than the one this was read at (${sha}), so it is not shown.`);
    }

    const hunk = hunkOfLine(file.patch, { line, side });

    if (hunk === undefined) {
        return said(t`This line is not part of the diff.`);
    }

    const key = fileKeyOf(file);

    return (
        <div className="surface-raised overflow-hidden rounded-xl" data-review-file="">
            <div className="border-border/50 flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 text-xs">
                <span className="min-w-32 flex-1 truncate font-mono">{file.path}</span>
                <span className="text-success-foreground font-mono">+{file.additions}</span>
                <span className="text-destructive font-mono">−{file.deletions}</span>
                {toFiles}
            </div>
            <div className="bg-[var(--surface-code)] outline-none" data-review-panel="" tabIndex={-1}>
                <ReviewDiff
                    address={source.address}
                    baseBranch={source.baseBranch}
                    baseSha={source.baseSha}
                    capabilities={source.capabilities}
                    draftComments={source.draftsByKey.get(key) ?? []}
                    draftCommitId={source.draftCommitId}
                    filesPage={source.pageOf.get(key) ?? 1}
                    fileText={source.fileText}
                    headSha={source.headSha}
                    hostLabel={source.hostLabel}
                    isSideBySide={source.isSideBySide}
                    locked={source.locked}
                    part={{ hunks: new Set([hunk]), isFirst: false, marked: [{ line, side, startLine: row.place.startLine }] }}
                    patch={file.patch}
                    patchBase={source.patchBase}
                    patchBaseSha={source.patchBaseSha}
                    patchSha={source.patchSha}
                    path={file.path}
                    pullUrl={source.pullUrl}
                    reviewCommitId={source.reviewCommitId}
                    stale={source.stale}
                    threads={NO_THREADS}
                />
            </div>
        </div>
    );
};

export default FindingCode;
