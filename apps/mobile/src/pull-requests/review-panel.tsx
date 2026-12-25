import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { ReviewVerdict } from "@neore/backend/source-control/types";
import { REVIEW_VERDICTS } from "@neore/backend/source-control/types";
import { isApprovalFromEarlier, VERDICT_CAPABILITIES } from "@neore/client-runtime";
import type { ReactNode } from "react";
import { Alert, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { COLORS } from "@/lib/colors";
import { useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import { DraftCard } from "./comments";
import type { PullRequestSnapshot } from "./pull-requests-api";
import type { ReviewDraft } from "./review-api";
import { submitBlock } from "./review-rules";
import { reviewText } from "./review-text";
import { BUTTON, HEADING, QUIET_BUTTON, SMALL } from "./styles";
import { pullRequestText } from "./text";
import type { ReviewState } from "./use-review";

const Verdicts = ({
    isOff,
    offered,
    onChoose,
    verdict,
}: {
    isOff: boolean;
    offered: ReadonlyArray<ReviewVerdict>;
    onChoose: (verdict: ReviewVerdict) => void;
    verdict: ReviewVerdict | null;
}) => {
    const text = reviewText();

    return (
        <View accessibilityLabel={text.verdictLabel} accessibilityRole="radiogroup">
            {offered.map((option) => (
                <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: option === verdict, disabled: isOff }}
                    disabled={isOff}
                    key={option}
                    onPress={() => onChoose(option)}
                    style={{ justifyContent: "center", minHeight: 44, opacity: isOff ? 0.5 : 1 }}
                >
                    <Text>{`${option === verdict ? "●" : "○"} ${text.verdicts[option]}`}</Text>
                </Pressable>
            ))}
        </View>
    );
};

/** Until the server has said what the review holds, nothing is written over it. */
const NoDraftYet = ({ hasLoadError, header, reason }: { hasLoadError: boolean; header: ReactNode; reason: string | undefined }) => (
    <ScrollView>
        {header}
        {hasLoadError
            ? <Text accessibilityRole="alert" style={{ padding: 16 }}>{reviewText().loadFailed}</Text>
            : (
                <Text accessibilityRole="progressbar" style={{ padding: 16 }}>
                    {reason ?? pullRequestText().loading}
                </Text>
            )}
    </ScrollView>
);

/** The review being written: how it judges the change, a summary, and the comments that go with it. It is the draft the web shows too. */
export const ReviewPanel = ({
    capabilities,
    header,
    isStale,
    review,
    snapshot,
}: {
    capabilities: HostCapabilityReportInput | undefined;
    header: ReactNode;
    isStale: boolean;
    review: ReviewState;
    snapshot: PullRequestSnapshot;
}) => {
    const text = reviewText();
    const control = useWriteControl("manage");
    const { draft } = review;

    if (draft === undefined) {
        return <NoDraftYet hasLoadError={review.hasLoadError} header={header} reason={control.reason} />;
    }

    const offered = REVIEW_VERDICTS.filter((verdict) => isHostCapabilityAvailable(capabilities, VERDICT_CAPABILITIES[verdict]));
    const { headSha } = snapshot.info;
    const isLocked = control.disabled || review.isBusy || draft?.submitting === true;
    const block = submitBlock(snapshot, draft, isStale);
    const cannotSubmit = isLocked || block !== undefined;
    const comments = draft?.comments ?? [];
    const askDiscard = (confirmed: ReviewDraft): void =>
        Alert.alert(text.discardTitle, text.discardBody, [
            { style: "cancel", text: text.cancel },
            { onPress: () => settleQuietly(review.discard(confirmed)), style: "destructive", text: text.discard },
        ]);

    return (
        <ScrollView automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled">
            {header}
            <View style={{ gap: 12, padding: 16 }}>
                <Text accessibilityRole="header" style={HEADING}>
                    {text.review}
                </Text>
                <Text style={SMALL}>{text.shared}</Text>
                <Verdicts
                    isOff={isLocked}
                    offered={offered}
                    onChoose={(verdict) => settleQuietly(review.setVerdict(snapshot, verdict))}
                    verdict={isApprovalFromEarlier(draft, headSha) ? null : draft?.verdict ?? null}
                />
                <Text>{text.summary}</Text>
                <TextInput
                    accessibilityLabel={text.summary}
                    editable={!isLocked}
                    multiline
                    onBlur={() => settleQuietly(review.saveSummary(snapshot))}
                    onChangeText={review.setSummary}
                    style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, minHeight: 88, padding: 12 }}
                    value={review.summary}
                />
                {comments.length > 0 && draft?.commitId !== headSha ? <Text>{text.earlierComments}</Text> : null}
                {block === undefined ? null : <Text>{text.blocks[block]}</Text>}
                {control.reason === undefined ? null : <Text>{control.reason}</Text>}
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ busy: review.isSubmitting, disabled: cannotSubmit }}
                    disabled={cannotSubmit}
                    onPress={() => settleQuietly(review.submit(snapshot))}
                    style={{ ...BUTTON, opacity: cannotSubmit ? 0.5 : 1 }}
                >
                    <Text style={{ color: COLORS.paper }}>{review.isSubmitting ? text.submitting : text.submit}</Text>
                </Pressable>
                {review.notice === undefined ? null : <Text accessibilityRole="alert">{review.notice}</Text>}
                {draft === null
                    ? null
                    : (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ disabled: isLocked }}
                            disabled={isLocked}
                            onPress={() => askDiscard(draft)}
                            style={{ ...QUIET_BUTTON, opacity: isLocked ? 0.5 : 1 }}
                        >
                            <Text>{text.discard}</Text>
                        </Pressable>
                    )}
                {comments.length === 0 ? <Text style={SMALL}>{text.commentsNone}</Text> : null}
            </View>
            {draft ? comments.map((comment) => <DraftCard comment={comment} draft={draft} key={comment.id} review={review} />) : null}
        </ScrollView>
    );
};
