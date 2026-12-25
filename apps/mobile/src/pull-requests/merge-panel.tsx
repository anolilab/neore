import type { MergeMethod } from "@neore/backend/source-control/types";
import { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import { CONFIRM_AFTER_MS, mergeBlock, mergeMethods } from "./merge-rules";
import { mergeText } from "./merge-text";
import type { PullRequestSnapshot } from "./pull-requests-api";
import { BUTTON, HEADING, QUIET_BUTTON, SMALL } from "./styles";
import type { MergeState } from "./use-merge";
import { shortSha } from "./words";

/** The second step of a merge: it names the pull request, the branch it goes into and the commit. */
const MergeConfirmation = ({
    isOff,
    method,
    onCancel,
    onConfirm,
    snapshot: { info },
}: {
    isOff: boolean;
    method: MergeMethod;
    onCancel: () => void;
    onConfirm: () => void;
    snapshot: PullRequestSnapshot;
}) => {
    const text = mergeText();
    // The second tap of a double tap on the button below must not confirm: the press counts only after the person could have read it.
    const [isShown, setIsShown] = useState(false);
    const [isReady, setIsReady] = useState(false);
    const isDisabled = isOff || !isReady;

    useEffect(() => {
        if (!isShown) {
            return undefined;
        }

        const timer = setTimeout(setIsReady, CONFIRM_AFTER_MS, true);

        return () => clearTimeout(timer);
    }, [isShown]);

    return (
        <Modal animationType="fade" onRequestClose={onCancel} onShow={() => setIsShown(true)} transparent visible>
            <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24 }} style={{ backgroundColor: "rgba(0, 0, 0, 0.4)" }}>
                <View accessibilityViewIsModal style={{ backgroundColor: COLORS.paper, borderRadius: 12, gap: 12, padding: 16 }}>
                    <Text accessibilityRole="header" style={{ ...HEADING, color: COLORS.ink }}>
                        {text.confirmTitle}
                    </Text>
                    <Text numberOfLines={4} style={{ color: COLORS.ink }}>
                        {info.title}
                    </Text>
                    <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{fill(text.target, { base: info.baseBranch })}</Text>
                    <Text style={{ ...SMALL, color: COLORS.ink }}>{`${text.methods[method]} · ${shortSha(info.headSha)}`}</Text>
                    <Pressable accessibilityRole="button" onPress={onCancel} style={QUIET_BUTTON}>
                        <Text style={{ color: COLORS.ink }}>{text.cancel}</Text>
                    </Pressable>
                    <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ disabled: isDisabled }}
                        disabled={isDisabled}
                        onPress={onConfirm}
                        style={{ ...BUTTON, opacity: isDisabled ? 0.5 : 1 }}
                    >
                        <Text style={{ color: COLORS.paper }}>{text.confirm}</Text>
                    </Pressable>
                </View>
            </ScrollView>
        </Modal>
    );
};

/** How to merge, when the repository allows more than one way. */
const MethodChoice = ({
    allowed,
    isOff,
    method,
    onChoose,
}: {
    allowed: ReadonlyArray<MergeMethod>;
    isOff: boolean;
    method: MergeMethod | null;
    onChoose: (method: MergeMethod) => void;
}) => {
    if (allowed.length < 2) {
        return null;
    }

    const text = mergeText();

    return (
        <View accessibilityLabel={text.methodLabel} accessibilityRole="radiogroup">
            {allowed.map((option) => (
                <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: option === method, disabled: isOff }}
                    disabled={isOff}
                    key={option}
                    onPress={() => onChoose(option)}
                    style={{ justifyContent: "center", minHeight: 44 }}
                >
                    <Text>{`${option === method ? "●" : "○"} ${text.methods[option]}`}</Text>
                </Pressable>
            ))}
        </View>
    );
};

/**
 * Merging an open pull request, in two steps. The confirmation is of the snapshot it was opened over: a newer one closes it, so what is
 * merged is always what was on screen when the person confirmed.
 */
export const MergePanel = ({
    hasFailed,
    host,
    isReading,
    merging,
    snapshot,
}: {
    /** The last refresh brought nothing: what is on screen may be behind. */
    hasFailed: boolean;
    host: string;
    isReading: boolean;
    merging: MergeState;
    snapshot: PullRequestSnapshot;
}) => {
    const text = mergeText();
    const control = useWriteControl("manage");
    const [chosen, setChosen] = useState<MergeMethod | null>(null);
    const [confirming, setConfirming] = useState<PullRequestSnapshot | undefined>();
    const { allowed, method } = mergeMethods(snapshot, chosen);
    const block = mergeBlock(snapshot, hasFailed);
    const isOff = control.disabled || isReading || merging.isMerging || block !== undefined;
    const isOpen = !merging.isMerged && snapshot.info.state === "open";

    return (
        <View style={{ gap: 12 }}>
            {isOpen
                ? (
                    <>
                        <Text accessibilityRole="header" style={HEADING}>
                            {text.heading}
                        </Text>
                        {block === undefined ? null : <Text>{fill(text.blocks[block], { host })}</Text>}
                        {control.reason === undefined ? null : <Text>{control.reason}</Text>}
                        {block === undefined ? <MethodChoice allowed={allowed} isOff={isOff} method={method} onChoose={setChosen} /> : null}
                        <Pressable
                            accessibilityHint={text.openHint}
                            accessibilityRole="button"
                            accessibilityState={{ busy: merging.isMerging, disabled: isOff }}
                            disabled={isOff}
                            onPress={() => setConfirming(snapshot)}
                            style={{ ...BUTTON, opacity: isOff ? 0.5 : 1 }}
                        >
                            <Text style={{ color: COLORS.paper }}>{merging.isMerging ? text.merging : text.open}</Text>
                        </Pressable>
                    </>
                )
                : null}
            {merging.notice === undefined ? null : <Text accessibilityRole="alert">{merging.notice}</Text>}
            {isOpen && confirming === snapshot && block === undefined && method !== null
                ? (
                    <MergeConfirmation
                        isOff={isOff}
                        method={method}
                        onCancel={() => setConfirming(undefined)}
                        onConfirm={() => {
                            setConfirming(undefined);
                            settleQuietly(merging.merge(confirming, method));
                        }}
                        snapshot={confirming}
                    />
                )
                : null}
        </View>
    );
};
