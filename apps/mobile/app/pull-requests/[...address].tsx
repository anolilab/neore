import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { PullRequestRef } from "@neore/backend/source-control/types";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, Text } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { fill } from "@/chat/collections/text";
import { settleQuietly } from "@/offline/quietly";
import { addressFromRoute } from "@/pull-requests/address";
import { CommentComposer, ReplyComposer } from "@/pull-requests/comments";
import { Commits } from "@/pull-requests/commits";
import { Files } from "@/pull-requests/files";
import { MergePanel } from "@/pull-requests/merge-panel";
import { Overview } from "@/pull-requests/overview";
import { ReadAge, ReadNotice, Tabs } from "@/pull-requests/parts";
import { comparisonOf } from "@/pull-requests/pull-requests-api";
import { ReviewPanel } from "@/pull-requests/review-panel";
import { reviewText } from "@/pull-requests/review-text";
import { pullRequestText } from "@/pull-requests/text";
import { useConversations } from "@/pull-requests/use-conversations";
import { useHostWrites } from "@/pull-requests/use-host-writes";
import { useMerge } from "@/pull-requests/use-merge";
import { useHostInfo, usePullRequest, useThreads } from "@/pull-requests/use-pull-requests";
import { useReview } from "@/pull-requests/use-review";
import { failureWords } from "@/pull-requests/words";

type View = "commits" | "files" | "overview" | "review";

const PullRequest = ({ address }: { address: PullRequestRef }) => {
    const text = pullRequestText();
    const [pressed, setPressed] = useState(0);
    const { host, isUnread, label } = useHostInfo(pressed, address.repository);
    const pull = usePullRequest(address);
    const threads = useThreads(address);
    const refresh = (): void => {
        setPressed((count) => count + 1);
        pull.refresh();
        threads.refresh();
    };
    const merging = useMerge(address, label, pull.refresh);
    const writes = useHostWrites(label);
    const conversations = useConversations({ address, capabilities: host?.capabilities, host: label, read: threads, writes });
    const review = useReview(address, label, pull.data?.info.headSha, refresh);
    const [view, setView] = useState<View>("overview");
    const { data: snapshot } = pull;
    const status = (
        <>
            <ReadAge isReading={pull.isReading} onRefresh={refresh} readAt={pull.readAt} />
            <ReadNotice failure={pull.failure} hasData={snapshot !== undefined} host={label} />
        </>
    );

    if (snapshot === undefined) {
        return <ScrollView>{status}</ScrollView>;
    }

    const shown = comparisonOf(snapshot.info);
    // Nothing is written over what may be behind the host: a read is under way, or the last one failed.
    const isStale = pull.isReading || pull.failure !== undefined;
    const openView = (next: View): void => {
        // A summary being typed is stored before its box leaves the screen: a press on a tab takes no focus from it.
        settleQuietly(review.saveSummary(snapshot));
        setView(next);
    };
    const header = (
        <>
            <Tabs
                onSelect={openView}
                selected={view}
                tabs={[
                    { key: "overview", label: text.overview },
                    { key: "files", label: reviewText().files },
                    ...snapshot.info.state === "open" ? [{ key: "review" as const, label: reviewText().review }] : [],
                    { key: "commits", label: text.commits },
                ]}
            />
            {status}
            {isUnread
                ? (
                    <Text accessibilityRole="alert" style={{ paddingHorizontal: 16 }}>
                        {fill(text.abilitiesUnread, { host: label })}
                    </Text>
                )
                : null}
        </>
    );

    if (view === "commits") {
        return <Commits address={address} header={header} host={label} leftOut={snapshot.leftOut.commits} pressed={pressed} shown={shown} />;
    }

    if (view === "files") {
        return (
            <>
                <Files
                    address={address}
                    conversations={conversations}
                    header={header}
                    host={label}
                    isStale={isStale}
                    leftOut={snapshot.leftOut.files}
                    offersComments={snapshot.info.state === "open" && isHostCapabilityAvailable(host?.capabilities, "review.lineComments")}
                    offersViewed={isHostCapabilityAvailable(host?.capabilities, "review.viewedMarks")}
                    onMoved={pull.refresh}
                    pressed={pressed}
                    review={review}
                    shown={shown}
                    threads={threads}
                    total={snapshot.info.changedFiles}
                    writes={writes}
                />
                <CommentComposer review={review} />
                <ReplyComposer conversations={conversations} host={label} isBusy={writes.busyId !== undefined} />
            </>
        );
    }

    if (view === "review" && snapshot.info.state === "open") {
        return (
            <>
                <ReviewPanel capabilities={host?.capabilities} header={header} isStale={isStale} review={review} snapshot={snapshot} />
                <CommentComposer review={review} />
            </>
        );
    }

    return (
        <Overview header={header} host={label} snapshot={snapshot}>
            {isHostCapabilityAvailable(host?.capabilities, "merge.now")
                ? <MergePanel hasFailed={pull.failure !== undefined} host={label} isReading={pull.isReading} merging={merging} snapshot={snapshot} />
                : null}
        </Overview>
    );
};

/** Keyed by the signed-in account and the pull request, so nothing read for one stays in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function PullRequestScreen() {
    const { user } = useAuth();
    const address = addressFromRoute(useLocalSearchParams<{ address?: string | string[] }>().address);

    if (address === undefined) {
        const text = pullRequestText();

        return (
            <Text accessibilityRole="alert" style={{ padding: 16 }}>
                {failureWords("not_found", text.hostFallback, text)}
            </Text>
        );
    }

    return <PullRequest address={address} key={`${user?.id ?? "none"}:${address.repository}#${String(address.number)}`} />;
}
