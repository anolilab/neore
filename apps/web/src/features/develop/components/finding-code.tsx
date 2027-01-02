"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";

import type { Row } from "../lib/findings";
import { shortSha } from "../lib/format";
import { hunkOfLine } from "../lib/guide-steps";
import { TOUCH } from "../lib/touch";
import type { CodeSource } from "../lib/use-code-source";
import FilePart from "./file-part";

/**
 * The file and hunk a row draws its code from, `null` when it draws none (the page has no diff, the patch does not show the line, the code is of
 * another commit). Two open rows with the same key hold the same code: only one of them draws what hangs off its lines.
 */
export const codeKeyOf = (row: Row, source: Pick<CodeSource, "filesByPath" | "patchSha" | "reviewable" | "showDiff">): string | null => {
    const { line, path, side } = row.place;
    const patch = path === null ? undefined : source.filesByPath.get(path)?.patch;

    if (
        path === null ||
        line === null ||
        side === null ||
        !source.showDiff ||
        !source.reviewable ||
        patch === undefined ||
        patch === null ||
        patch === "" ||
        row.thread?.isOutdated === true ||
        (row.finding !== undefined && row.finding.lastReadSha !== source.patchSha)
    ) {
        return null;
    }

    const hunk = hunkOfLine(patch, { line, side });

    return hunk === undefined ? null : `${path}\u{0}${String(hunk)}`;
};

/**
 * The code around a finding's line: the file's whole patch, of which only the hunk that holds the line is open, and nothing that hangs off the
 * whole file, so no comment box or thread is drawn twice (the conversation of a thread is in the row, not in its code). `draws` is false when
 * another open row holds the same hunk: its code is shown, and what hangs off the lines is drawn there. Where the code is not the commit the
 * finding was read at, or the patch does not show the line, nothing is drawn and the row says why.
 */
const FindingCode = ({ draws, row, source }: { draws: boolean; row: Row; source: CodeSource }) => {
    const { t } = useLingui();
    const { line, path, side } = row.place;

    if (path === null || line === null || side === null) {
        return null;
    }

    const toFiles = (
        <Button className={`h-auto px-1 py-0.5 text-xs ${TOUCH}`} onClick={() => source.onOpenFile(path)} type="button" variant="link">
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

    if (file === undefined) {
        return said(t`${source.hostLabel} sent no diff for this file.`);
    }

    if (file.patch === null || file.patch === "") {
        return <FilePart file={file} source={source} threads={false} />;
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

    return (
        <FilePart
            file={file}
            part={{
                hunks: new Set([hunk]),
                isFirst: false,
                marked: [{ line, side, startLine: row.place.startLine }],
                ...(!draws && { quiet: new Set([hunk]) }),
            }}
            source={source}
            threads={false}
        />
    );
};

export default FindingCode;
