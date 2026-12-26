import { allowSays } from "@neore/ai/utils/permission-options";
import { Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import type { HostPermission, PermissionChoice, PermissionClient } from "./api";
import { allowChoice, declineChoice, isCommandMissing, isPlanMissing } from "./api";
import { planPieces } from "./plan-pieces";
import type { HostPermissionText } from "./text";
import type { HostPermissionsState, PermissionCardState } from "./use-host-permissions";
import { useHostPermissions } from "./use-host-permissions";

/** The part of the window the requests may take: a long command scrolls inside this, so the message box stays in view. */
const WINDOW_SHARE = 0.5;

const AnswerButton = ({ isDisabled, label, onPress, tool }: { isDisabled: boolean; label: string; onPress: () => void; tool: string }) => (
    <Pressable
        accessibilityLabel={`${label}: ${tool}`}
        accessibilityRole="button"
        accessibilityState={{ disabled: isDisabled }}
        disabled={isDisabled}
        onPress={onPress}
        style={{
            alignItems: "center",
            borderColor: COLORS.edge,
            borderRadius: 8,
            borderWidth: 1,
            justifyContent: "center",
            minHeight: 44,
            opacity: isDisabled ? 0.5 : 1,
            paddingHorizontal: 16,
        }}
    >
        <Text style={{ fontWeight: "600" }}>{label}</Text>
    </Pressable>
);

/** Why this request can only be declined here, if so. */
const declineOnlyNote = (request: HostPermission, text: HostPermissionText): string | undefined => {
    if (request.incomplete === true) {
        return text.incomplete;
    }

    if (request.tainted === true) {
        return text.tainted;
    }

    if (request.restored === true) {
        return text.restored;
    }

    if (isPlanMissing(request)) {
        return text.planMissing;
    }

    if (isCommandMissing(request)) {
        return text.commandMissing;
    }

    // An option that ends the agent's permission checks is left out before it reaches the phone.
    return request.plan !== undefined && allowChoice(request) === undefined ? text.bypassOnly : undefined;
};

/** The agent's plan, whole and as it was written: Markdown is not drawn, so nothing in it (a comment, a link's address) can hide. */
const PlanText = ({ plan, title }: { plan: string; title: string }) => (
    <View style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, gap: 4, padding: 8 }}>
        <Text accessibilityRole="header" style={{ fontSize: 12, fontWeight: "600" }}>
            {title}
        </Text>
        <View>
            {planPieces(plan).map((piece, index) => (
                // eslint-disable-next-line react-x/no-array-index-key -- the pieces of one plan never move
                <Text key={index} selectable>
                    {piece}
                </Text>
            ))}
        </View>
    </View>
);

interface CardProps {
    canWrite: boolean;
    card: PermissionCardState;
    onAnswer: (choice: PermissionChoice) => void;
    request: HostPermission;
    text: HostPermissionText;
}

/** One request, whole: nothing of what the agent asked is shortened, since the person allows what they read here. */
const HostPermissionCard = ({ canWrite, card, onAnswer, request, text }: CardProps) => {
    const allow = allowChoice(request);
    const allowName = allow && allowSays(request.options, { command: request.command, kind: request.toolKind, plan: request.plan });
    const note = declineOnlyNote(request, text);
    const isDisabled = !canWrite || card.send !== "idle";

    return (
        <View style={{ borderColor: COLORS.edge, borderRadius: 10, borderWidth: 1, gap: 6, padding: 12 }}>
            <Text style={{ fontSize: 12 }}>{text.asks}</Text>
            <Text style={{ fontWeight: "600" }}>{request.tool}</Text>
            {request.target === undefined ? null : <Text selectable style={{ fontFamily: "monospace", fontSize: 12 }}>{request.target}</Text>}
            {request.command === undefined ? null : <Text selectable style={{ fontFamily: "monospace", fontSize: 12 }}>{request.command}</Text>}
            {request.plan === undefined ? null : <PlanText plan={request.plan} title={text.plan} />}
            {request.folder === undefined ? null : <Text style={{ fontSize: 12 }}>{fill(text.inFolder, { folder: request.folder })}</Text>}
            {allowName === undefined ? null : <Text style={{ fontSize: 12 }}>{fill(text.allowMeans, { option: allowName })}</Text>}
            {note === undefined ? null : <Text style={{ fontSize: 12 }}>{note}</Text>}
            {card.failure === undefined ? null : <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{card.failure}</Text>}
            {card.send === "sent" ? <Text accessibilityLiveRegion="polite" style={{ fontSize: 12 }}>{text.sent}</Text> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {allow === undefined ? null : <AnswerButton isDisabled={isDisabled} label={text.allow} onPress={() => onAnswer(allow)} tool={request.tool} />}
                <AnswerButton isDisabled={isDisabled} label={text.decline} onPress={() => onAnswer(declineChoice(request))} tool={request.tool} />
            </View>
        </View>
    );
};

const PermissionScroll = ({ canWrite, state: { answer, cardOf, requests }, text }: { canWrite: boolean; state: HostPermissionsState; text: HostPermissionText }) => {
    const { height } = useWindowDimensions();

    return (
        <ScrollView
            accessibilityLabel={text.label}
            contentContainerStyle={{ gap: 8, padding: 12 }}
            keyboardShouldPersistTaps="handled"
            style={{ flexGrow: 0, flexShrink: 1, maxHeight: Math.round(height * WINDOW_SHARE) }}
        >
            {requests.map((request) => (
                <HostPermissionCard
                    canWrite={canWrite}
                    card={cardOf(request)}
                    key={request.requestId}
                    onAnswer={(choice) => settleQuietly(answer(request, choice))}
                    request={request}
                    text={text}
                />
            ))}
        </ScrollView>
    );
};

interface ListProps {
    announce: (message: string) => void;
    canWrite: boolean;
    client: () => PermissionClient;
    enabled: boolean;
    text: HostPermissionText;
    threadId: string | undefined;
}

/** The permission requests a coding agent's live turn waits on, above the message box. Nothing shows when none waits. */
export const HostPermissionList = ({ announce, canWrite, client, enabled, text, threadId }: ListProps) => {
    const state = useHostPermissions({ announce, client, enabled, text, threadId });

    return state.requests.length === 0 ? null : <PermissionScroll canWrite={canWrite} state={state} text={text} />;
};
