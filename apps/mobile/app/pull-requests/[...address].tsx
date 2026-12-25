import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { PullRequestRef } from "@neore/backend/source-control/types";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, Text } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { fill } from "@/chat/collections/text";
import { addressFromRoute } from "@/pull-requests/address";
import { Commits } from "@/pull-requests/commits";
import { Files } from "@/pull-requests/files";
import { MergePanel } from "@/pull-requests/merge-panel";
import { Overview } from "@/pull-requests/overview";
import { ReadAge, ReadNotice, Tabs } from "@/pull-requests/parts";
import { comparisonOf } from "@/pull-requests/pull-requests-api";
import { reviewText } from "@/pull-requests/review-text";
import { pullRequestText } from "@/pull-requests/text";
import { useMerge } from "@/pull-requests/use-merge";
import { useHostInfo, usePullRequest, useThreads } from "@/pull-requests/use-pull-requests";
import { failureWords } from "@/pull-requests/words";

type View = "commits" | "files" | "overview";

const PullRequest = ({ address }: { address: PullRequestRef }) => {
    const text = pullRequestText();
    const [pressed, setPressed] = useState(0);
    const { host, isUnread, label } = useHostInfo(pressed);
    const pull = usePullRequest(address);
    const threads = useThreads(address);
    const refresh = (): void => {
        setPressed((count) => count + 1);
        pull.refresh();
        threads.refresh();
    };
    const merging = useMerge(address, label, pull.refresh);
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
    const header = (
        <>
            <Tabs
                onSelect={setView}
                selected={view}
                tabs={[
                    { key: "overview", label: text.overview },
                    { key: "files", label: reviewText().files },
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
            <Files
                address={address}
                header={header}
                host={label}
                leftOut={snapshot.leftOut.files}
                pressed={pressed}
                shown={shown}
                threads={threads}
                total={snapshot.info.changedFiles}
            />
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
