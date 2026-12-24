import type { PullComparison, PullRequestFile, PullRequestRef, ReviewThread } from "@neore/backend/source-control/types";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import { BackHandler, FlatList, Pressable, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { getClient } from "@/lib/lunora";

import { FileDiffView } from "./file-diff";
import { readFilesPage } from "./files-api";
import { LoadMore, ReadNotice } from "./parts";
import { comparisonKey } from "./pull-requests-api";
import { canCommentOn } from "./review-rules";
import { reviewText } from "./review-text";
import { QUIET_BUTTON, SMALL } from "./styles";
import type { HostPages } from "./use-host-read";
import { useHostPages, useRetryOnRefresh } from "./use-host-read";
import type { ReviewState } from "./use-review";

const StepButton = ({ label, onPress }: { label: string; onPress: (() => void) | undefined }) => (
    <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: onPress === undefined }}
        disabled={onPress === undefined}
        onPress={onPress}
        style={{ ...QUIET_BUTTON, flexGrow: 1, opacity: onPress === undefined ? 0.5 : 1 }}
    >
        <Text>{label}</Text>
    </Pressable>
);

/** Back to the list, and to the file before and after. Android's own back does the first too, instead of leaving the pull request. */
const FileHeader = ({
    file,
    files,
    onOpen,
    total,
}: {
    file: PullRequestFile;
    files: ReadonlyArray<PullRequestFile>;
    onOpen: (path: string | undefined) => void;
    total: number;
}) => {
    const text = reviewText();
    const index = files.indexOf(file);
    const before = files[index - 1];
    const after = files[index + 1];

    useEffect(() => {
        const listener = BackHandler.addEventListener("hardwareBackPress", () => {
            onOpen(undefined);

            return true;
        });

        return () => listener.remove();
    }, [onOpen]);

    return (
        <View style={{ gap: 8, padding: 16 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <StepButton label={text.allFiles} onPress={() => onOpen(undefined)} />
                <StepButton label={text.previousFile} onPress={before && (() => onOpen(before.path))} />
                <StepButton label={text.nextFile} onPress={after && (() => onOpen(after.path))} />
            </View>
            <Text style={SMALL}>{fill(text.filePosition, { position: index + 1, total })}</Text>
            <Text accessibilityRole="header" style={{ fontWeight: "600" }}>
                {file.path}
            </Text>
            {file.previousPath === null ? null : <Text style={SMALL}>{fill(text.renamedFrom, { path: file.previousPath })}</Text>}
        </View>
    );
};

const fileLine = (file: PullRequestFile, review: ReviewState, threads: ReadonlyArray<ReviewThread>): string => {
    const text = reviewText();
    const drafts = review.draft?.comments.filter((comment) => comment.path === file.path).length ?? 0;
    const open = threads.filter((thread) => !thread.isResolved && thread.path === file.path).length;

    return [
        text.fileStates[file.status],
        `+${String(file.additions)} −${String(file.deletions)}`,
        ...open > 0 ? [fill(text.openThreads, { count: open })] : [],
        ...drafts > 0 ? [fill(text.ownComments, { count: drafts })] : [],
    ].join(" · ");
};

/** The changed files of the comparison on screen, and one of them opened. */
export const Files = ({
    address,
    header,
    host,
    isStale,
    leftOut,
    offersComments,
    pressed,
    review,
    shown,
    threads,
    total,
}: {
    address: PullRequestRef;
    header: ReactElement;
    host: string;
    /** What is on screen may be behind the host, or is being read again: nothing new is written on it. */
    isStale: boolean;
    leftOut: number;
    offersComments: boolean;
    /** How often the screen's Refresh was pressed. */
    pressed: number;
    review: ReviewState;
    shown: PullComparison;
    threads: HostPages<ReviewThread, string>;
    total: number;
}) => {
    const text = reviewText();
    const files = useHostPages<PullRequestFile, number>(
        `files:${address.repository}#${String(address.number)}:${comparisonKey(shown)}`,
        async (page, context) => await readFilesPage(getClient(), address, shown, page ?? 1, context),
    );

    useRetryOnRefresh(pressed, files);

    const [path, setPath] = useState<string | undefined>();
    const file = path === undefined ? undefined : files.items.find((item) => item.path === path);
    const { draft } = review;

    if (file !== undefined) {
        return (
            <FileDiffView
                canComment={offersComments && canCommentOn(draft, shown.headSha, isStale)}
                file={file}
                header={(
                    <>
                        {header}
                        <FileHeader file={file} files={files.items} onOpen={setPath} total={total} />
                        {draft && draft.comments.length > 0 && draft.commitId !== shown.headSha ? <Text style={{ ...SMALL, padding: 16 }}>{text.edits.head_moved}</Text> : null}
                        {threads.hasMore || threads.failure !== undefined ? <Text style={{ ...SMALL, paddingHorizontal: 16 }}>{text.threadsMissing}</Text> : null}
                    </>
                )}
                headSha={shown.headSha}
                key={file.path}
                review={review}
                threads={threads.items}
            />
        );
    }

    return (
        <FlatList
            data={files.items}
            keyExtractor={(item) => item.path}
            ListEmptyComponent={files.data === undefined ? undefined : <Text style={{ padding: 16 }}>{text.filesNone}</Text>}
            ListFooterComponent={(
                <>
                    <LoadMore failure={files.moreFailure} hasMore={files.hasMore} host={host} isLoading={files.isLoadingMore} onPress={files.loadMore} />
                    {leftOut > 0 ? <Text style={{ ...SMALL, padding: 16 }}>{fill(text.leftOutFiles, { count: leftOut, host })}</Text> : null}
                </>
            )}
            ListHeaderComponent={(
                <>
                    {header}
                    <ReadNotice failure={files.failure} hasData={files.data !== undefined} host={host} />
                    {threads.hasMore || threads.failure !== undefined
                        ? (
                            <View>
                                <Text style={{ ...SMALL, paddingHorizontal: 16 }}>{text.threadsMissing}</Text>
                                <LoadMore
                                    failure={threads.failure ?? threads.moreFailure}
                                    hasMore={threads.hasMore}
                                    host={host}
                                    isLoading={threads.isLoadingMore}
                                    onPress={threads.loadMore}
                                />
                            </View>
                        )
                        : null}
                </>
            )}
            renderItem={({ item }) => (
                <Pressable accessibilityRole="button" onPress={() => setPath(item.path)} style={{ gap: 4, minHeight: 44, paddingHorizontal: 16, paddingVertical: 12 }}>
                    <Text style={{ fontWeight: "600" }}>{item.path}</Text>
                    <Text style={SMALL}>{fileLine(item, review, threads.items)}</Text>
                </Pressable>
            )}
        />
    );
};
