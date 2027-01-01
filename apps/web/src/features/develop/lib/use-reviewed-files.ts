import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import type { NewCommentStore } from "../components/new-comment-session";
import type { DraftCommentEntry } from "../components/review-diff";
import { viewedStatesOf } from "./review";
import type { PullRequestAddress } from "./use-develop";
import { usePullRequestFiles } from "./use-develop";
import { useReadToEnd } from "./use-read-to-end";
import { useReviewDraft, useReviewThreads, useViewedFiles } from "./use-review";

export interface FileEntry {
    additions: number;
    deletions: number;
    patch: string | null;
    patchState: "full" | "host_omitted" | "over_budget" | "truncated";
    path: string;
    previousPath: string | null;
    status: string;
}

/** A row's identity in the list: a rename is its own row. */
export const fileKeyOf = (file: FileEntry): string => `${file.previousPath ?? ""}→${file.path}`;

/** The comment, with the base branch its old-side line number belongs to when that is known. */
const withBase = (comment: DraftCommentEntry, saved: { base: string; baseSha: string | undefined } | undefined): DraftCommentEntry =>
    saved === undefined ? comment : { ...comment, base: saved.base, baseSha: saved.baseSha };

/** One empty list for every row without review items, so an empty row's props stay the same between renders. Never mutated. */
export const NONE: never[] = [];

/**
 * Review items (threads, draft comments) grouped by the row that owns them, in their own order, in one pass. A row owns
 * what is recorded under its path now or under the one it had before a rename; what no row owns is `stray`.
 */
export const groupByFile = <Item extends { path: string }>(
    files: ReadonlyArray<FileEntry>,
    items: ReadonlyArray<Item>,
): { byFile: ReadonlyMap<string, Item[]>; stray: Item[] } => {
    const owners = new Map<string, string[]>();

    for (const file of files) {
        const key = fileKeyOf(file);
        const paths = file.previousPath && file.previousPath !== file.path ? [file.path, file.previousPath] : [file.path];

        for (const path of paths) {
            const list = owners.get(path);

            if (list) {
                list.push(key);
            } else {
                owners.set(path, [key]);
            }
        }
    }

    const byFile = new Map<string, Item[]>();
    const stray: Item[] = [];

    for (const item of items) {
        const keys = owners.get(item.path);

        if (!keys) {
            stray.push(item);
            continue;
        }

        for (const key of keys) {
            const list = byFile.get(key);

            if (list) {
                list.push(item);
            } else {
                byFile.set(key, [item]);
            }
        }
    }

    return { byFile, stray };
};

/**
 * What the Files tab and the guide both show a change from: the files of one comparison (every page, read to the end), the review threads,
 * the viewed marks and the pending draft, grouped by the file that owns them, with the commits the patches and the draft belong to.
 */
export const useReviewedFiles = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    headSha,
    newCommentStore,
}: {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string | undefined;
    capabilities: HostCapabilityReportInput;
    headSha: string;
    newCommentStore: NewCommentStore;
}) => {
    const files = usePullRequestFiles(address, headSha, baseBranch, true, baseSha ?? "");
    const reviewable = isHostCapabilityAvailable(capabilities, "review.lineComments");
    const viewedEnabled = isHostCapabilityAvailable(capabilities, "review.viewedMarks");
    const draft = useReviewDraft(reviewable ? address : undefined);
    const threads = useReviewThreads(address, reviewable);
    const viewed = useViewedFiles(address, viewedEnabled);
    const viewedStates = useMemo(() => viewedStatesOf(viewed.data?.pages ?? []), [viewed.data]);
    const loadedThreads = useMemo(() => (threads.data?.pages ?? []).flatMap((page) => (page.status === "ok" ? page.threads : [])), [threads.data]);
    const loadedDraftComments = draft.data?.comments ?? NONE;

    useReadToEnd(threads);
    useReadToEnd(viewed);

    const { failure, fetchNextPage, hasNextPage, isFetchingNextPage } = files;
    // Pages are read one after another, so a push in between can move a file onto a second page: keep its first place.
    const listed = useMemo(
        () => [
            ...new Map((files.data?.pages ?? NONE).flatMap((page) => (page.status === "ok" ? page.files : [])).map((file) => [fileKeyOf(file), file])).values(),
        ],
        [files.data],
    );
    // A file is asked for again by the page it was listed on.
    const pageOf = useMemo(
        () =>
            new Map(
                (files.data?.pages ?? NONE).flatMap((page) => (page.status === "ok" ? page.files.map((file) => [fileKeyOf(file), page.page] as const) : [])),
            ),
        [files.data],
    );
    const threadGroups = useMemo(() => groupByFile(listed, loadedThreads), [listed, loadedThreads]);
    const patchSha = files.loadedHeadSha;
    const patchBase = files.loadedBaseBranch;
    const patchBaseSha = files.loadedBaseSha;
    // Another revision only when both sides name a base commit and they differ: a host that omits it from either read says nothing
    // about a change, and the head and the base branch decide (line actions still wait for a verified base commit).
    const baseCommitDiffers = patchBaseSha !== undefined && patchBaseSha !== "" && baseSha !== undefined && baseSha !== "" && patchBaseSha !== baseSha;
    // The draft keeps the commit its comments were written at (not the page's head), and an edit on any other is refused.
    const draftCommitId = draft.data?.commitId ?? patchSha;
    // The commit a review is fixed at, only once it holds comments: a draft row with none does not hold a new comment to its commit.
    const reviewCommitId = draft.data && draft.data.comments.length > 0 ? draft.data.commitId : undefined;
    // The base branch an old-side comment's line number belongs to is known only for a comment saved from this view, by the id the host
    // gave it (it can arrive after the draft shows the comment). The host keeps no base for a draft, so any other old-side comment has
    // none known and is listed apart, never placed by guessing from the diff on screen.
    const savedBases = useSyncExternalStore(newCommentStore.subscribe, newCommentStore.getSavedBases, newCommentStore.getSavedBases);
    const draftComments = useMemo(
        // Only an old-side line number depends on the base branch: the other comments stay the very objects the draft holds, so a new
        // comment on one file does not draw the others again.
        () => loadedDraftComments.map((comment) => (comment.side === "old" ? withBase(comment, savedBases.get(comment.id)) : comment)),
        [loadedDraftComments, savedBases],
    );
    const draftGroups = useMemo(() => groupByFile(listed, draftComments), [listed, draftComments]);

    // Keep loading until the host has nothing more to list: the pages are bounded by the host's own ceiling.
    useEffect(() => {
        if (hasNextPage && !isFetchingNextPage && !failure) {
            void fetchNextPage();
        }
    }, [failure, fetchNextPage, hasNextPage, isFetchingNextPage]);

    return {
        baseCommitDiffers,
        draft,
        draftCommitId,
        draftComments,
        draftGroups,
        files,
        listed,
        pageOf,
        patchBase,
        patchBaseSha,
        patchSha,
        reviewable,
        reviewCommitId,
        threadGroups,
        threads,
        viewed,
        viewedEnabled,
        viewedStates,
    };
};
