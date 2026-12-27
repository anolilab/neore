import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { openSignInLink } from "@/computers/sign-in/open-link";
import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import { MIN_TARGET } from "./size";
import { noPullRequestOf, pullRequestErrorOf, spokenOf, statusOf, stopProblemText } from "./status-text";
import { hostCommitText } from "./text";
import { useAnnounced } from "./use-announced";
import type { HostCommit } from "./use-host-commit";

/** What the commit and its pull request came to, said as a live region and, on iOS, announced (`useAnnounced`), so a screen reader hears each change: only ever what the computer answered. */
export const StatusSection = ({ commit }: { commit: HostCommit }) => {
    const text = hostCommitText();
    const { pullRequest, state, stopProblem } = commit;
    const [isLinkFailed, setIsLinkFailed] = useState(false);
    const status = statusOf(state);

    useAnnounced(spokenOf(commit));

    const openLink = (url: string) => {
        const run = async () => {
            setIsLinkFailed(await openSignInLink(url) === "failed");
        };

        setIsLinkFailed(false);
        settleQuietly(run());
    };

    return (
        <View accessibilityLiveRegion="polite" style={{ gap: 6 }}>
            {status === undefined
                ? null
                : (
                <Text accessibilityRole={status.tone === "failed" ? "alert" : undefined} style={{ color: status.tone === "failed" ? COLORS.error : COLORS.ink }}>
                    {status.text}
                </Text>
                )}
            {pullRequest.kind === "opening" ? <Text>{text.opening}</Text> : null}
            {stopProblem !== undefined && state.kind === "running" ? <Text style={{ color: COLORS.error }}>{stopProblemText(stopProblem)}</Text> : null}
            {state.kind === "done" && !state.commit.canOpenPullRequest ? <Text style={{ color: COLORS.quiet }}>{noPullRequestOf(state.commit)}</Text> : null}
            {pullRequest.kind === "opened"
                ? (
                <Pressable accessibilityRole="link" onPress={() => openLink(pullRequest.url)} style={{ justifyContent: "center", minHeight: MIN_TARGET }}>
                    <Text style={{ color: COLORS.ink, textDecorationLine: "underline" }}>{text.viewRequest}</Text>
                </Pressable>
                )
                : null}
            {isLinkFailed ? <Text style={{ color: COLORS.error }}>{text.linkFailed}</Text> : null}
            {pullRequest.kind === "error" ? <Text style={{ color: COLORS.error }}>{pullRequestErrorOf(pullRequest)}</Text> : null}
        </View>
    );
};
