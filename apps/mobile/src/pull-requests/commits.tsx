import type { PullComparison, PullRequestRef } from "@neore/backend/source-control/types";
import type { ReactElement } from "react";
import { FlatList, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";

import { LoadMore, ReadNotice } from "./parts";
import { SMALL } from "./styles";
import { pullRequestText } from "./text";
import { useRetryOnRefresh } from "./use-host-read";
import { useCommits } from "./use-pull-requests";
import { commitSubject, shortSha } from "./words";

/** The commits of the comparison on screen, oldest first as the host lists them. */
export const Commits = ({
    address,
    header,
    host,
    leftOut,
    pressed,
    shown,
}: {
    address: PullRequestRef;
    header: ReactElement;
    host: string;
    leftOut: number;
    /** How often the screen's Refresh was pressed. */
    pressed: number;
    shown: PullComparison;
}) => {
    const text = pullRequestText();
    const commits = useCommits(address, shown);

    useRetryOnRefresh(pressed, commits);

    return (
        <FlatList
            data={commits.items}
            keyExtractor={(commit) => commit.sha}
            ListEmptyComponent={commits.data === undefined ? undefined : <Text style={{ padding: 16 }}>{text.commitsNone}</Text>}
            ListFooterComponent={(
                <>
                    <LoadMore failure={commits.moreFailure} hasMore={commits.hasMore} host={host} isLoading={commits.isLoadingMore} onPress={commits.loadMore} />
                    {leftOut > 0 ? <Text style={{ ...SMALL, padding: 16 }}>{fill(text.leftOutCommits, { count: leftOut, host })}</Text> : null}
                </>
            )}
            ListHeaderComponent={(
                <>
                    {header}
                    <ReadNotice failure={commits.failure} hasData={commits.data !== undefined} host={host} />
                </>
            )}
            renderItem={({ item }) => (
                <View accessible style={{ gap: 4, paddingHorizontal: 16, paddingVertical: 12 }}>
                    <Text>{commitSubject(item.message)}</Text>
                    <Text style={SMALL}>{`${shortSha(item.sha)} · ${item.authorName} · ${new Date(item.committedAt).toLocaleDateString()}`}</Text>
                </View>
            )}
        />
    );
};
