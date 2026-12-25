import type { ReactNode } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { settleQuietly } from "@/offline/quietly";

import { httpsUrl } from "./address";
import type { PullRequestSnapshot } from "./pull-requests-api";
import { ERROR_TEXT, HEADING, QUIET_BUTTON, SMALL } from "./styles";
import { pullRequestText } from "./text";
import { checksLines, failureWords, requirementWords, stateWords } from "./words";

const Checks = ({ checks, host }: { checks: PullRequestSnapshot["checks"]; host: string }) => {
    const text = pullRequestText();

    if (checks === undefined) {
        return <Text accessibilityRole="progressbar">{text.loading}</Text>;
    }

    if (checks.status !== "ok") {
        return (
            <Text accessibilityRole="alert" style={ERROR_TEXT}>
                {failureWords(checks.status, host, text)}
            </Text>
        );
    }

    return (
        <>
            {checksLines(checks.value, host, text).map((line) => (
                <Text key={line}>{line}</Text>
            ))}
            {checks.value.checks.map((check, index) => (
                // A name is not unique across runs, and a commit status has no id: the place in the list tells those apart.
                // eslint-disable-next-line react-x/no-array-index-key -- see above
                <View accessible key={`${check.id ?? check.name}:${index}`} style={{ gap: 2, paddingVertical: 4 }}>
                    <Text>{check.name}</Text>
                    <Text style={{ ...SMALL, ...check.state === "failure" && ERROR_TEXT }}>
                        {`${text.checkStates[check.state]} · ${requirementWords(check.required, text)}`}
                    </Text>
                </View>
            ))}
        </>
    );
};

/** What the pull request is and where it stands. Everything the host wrote is shown as plain text. */
export const Overview = ({ children, header, host, snapshot }: { children?: ReactNode; header: ReactNode; host: string; snapshot: PullRequestSnapshot }) => {
    const text = pullRequestText();
    const { checks, info } = snapshot;
    const url = httpsUrl(info.url);

    return (
        <ScrollView keyboardShouldPersistTaps="handled">
            {header}
            <View style={{ gap: 12, padding: 16 }}>
                <Text accessibilityRole="header" style={{ fontSize: 18, fontWeight: "600" }}>
                    {info.title}
                </Text>
                <Text>{`${stateWords(info, text)} · ${info.repository}#${String(info.number)} · ${fill(text.byAuthor, { author: info.authorLogin })}`}</Text>
                <Text>{fill(text.branches, { base: info.baseBranch, head: info.headBranch })}</Text>
                <Text style={SMALL}>{fill(text.changes, { added: info.additions, files: info.changedFiles, removed: info.deletions })}</Text>
                {url === undefined
                    ? null
                    : (
                        <Pressable accessibilityRole="link" onPress={() => settleQuietly(Linking.openURL(url))} style={QUIET_BUTTON}>
                            <Text>{fill(text.openOnHost, { host })}</Text>
                        </Pressable>
                    )}
                {children}
                <Text accessibilityRole="header" style={HEADING}>
                    {text.checks}
                </Text>
                <Checks checks={checks} host={host} />
                <Text accessibilityRole="header" style={HEADING}>
                    {text.description}
                </Text>
                <Text selectable>{info.body.trim() === "" ? text.descriptionNone : info.body}</Text>
                {info.bodyTruncated ? <Text style={SMALL}>{fill(text.descriptionCut, { host })}</Text> : null}
            </View>
        </ScrollView>
    );
};
