import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { ReviewThread } from "@neore/backend/source-control/types";
import { useMemo, useState } from "react";

import type { NewCommentStore } from "../components/new-comment-session";
import type { DraftCommentEntry } from "../components/review-diff";
import type { PullRequestAddress } from "./use-develop";
import type { FileTextReader } from "./use-file-text";
import { useFileText } from "./use-file-text";
import { useIsSideBySide } from "./use-is-side-by-side";
import type { FileEntry } from "./use-reviewed-files";
import { useReviewedFiles } from "./use-reviewed-files";

/** What the code of a review page is drawn from: the whole patches of the change, read once for the page, and what hangs off them. */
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
    threadsByKey: ReadonlyMap<string, ReviewThread[]>;
}

export const filesStateOf = (files: { data: unknown; failure: unknown; hasNextPage: boolean; isFetchingNextPage: boolean }): CodeSource["filesState"] => {
    if (files.failure !== undefined) {
        return "failed";
    }

    return files.data === undefined || files.hasNextPage || files.isFetchingNextPage ? "loading" : "loaded";
};

/**
 * Everything a page that draws the code of a change needs, in one object: the files of the comparison, the drafts and threads that belong to
 * them, and how the diffs are laid out. `setColumn` takes the element whose width says whether they stand side by side.
 */
export const useCodeSource = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    headSha,
    hostLabel,
    newCommentStore,
    onOpenFile,
    pullUrl,
    refreshing = false,
    showDiff,
    stale = false,
}: {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string | undefined;
    capabilities: HostCapabilityReportInput;
    headSha: string;
    hostLabel: string;
    newCommentStore: NewCommentStore;
    onOpenFile: (path: string) => void;
    pullUrl: string;
    refreshing?: boolean;
    showDiff: boolean;
    stale?: boolean;
}) => {
    const reviewed = useReviewedFiles({ address, baseBranch, baseSha, capabilities, headSha, newCommentStore });
    const fileText = useFileText(address);
    const [column, setColumn] = useState<HTMLElement | null>(null);
    const isSideBySide = useIsSideBySide(column) === true;
    const { draftCommitId, draftGroups, files, listed, pageOf, patchBase, patchBaseSha, patchSha, reviewCommitId, threadGroups } = reviewed;
    const filesByPath = useMemo(() => new Map(listed.map((file) => [file.path, file])), [listed]);
    const filesState = filesStateOf(files);
    const locked = reviewed.draft.data?.submitting === true;
    const reviewable = reviewed.reviewable && isHostCapabilityAvailable(capabilities, "review.lineComments");
    const hiddenStale = stale || refreshing;

    const source = useMemo<CodeSource>(() => {
        return {
            address,
            baseBranch,
            baseSha,
            capabilities,
            draftCommitId,
            draftsByKey: draftGroups.byFile as ReadonlyMap<string, DraftCommentEntry[]>,
            fileText,
            filesByPath,
            filesState,
            headSha,
            hostLabel,
            isSideBySide,
            locked,
            onOpenFile,
            pageOf,
            patchBase,
            patchBaseSha,
            patchSha,
            pullUrl,
            reviewable,
            reviewCommitId,
            showDiff,
            stale: hiddenStale,
            threadsByKey: threadGroups.byFile as ReadonlyMap<string, ReviewThread[]>,
        };
    }, [
        address,
        baseBranch,
        baseSha,
        capabilities,
        draftCommitId,
        draftGroups.byFile,
        fileText,
        filesByPath,
        filesState,
        headSha,
        hiddenStale,
        hostLabel,
        isSideBySide,
        locked,
        onOpenFile,
        pageOf,
        patchBase,
        patchBaseSha,
        patchSha,
        pullUrl,
        reviewCommitId,
        reviewable,
        showDiff,
        threadGroups.byFile,
    ]);

    return { files, listed, patchSha, setColumn, source };
};
