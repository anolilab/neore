import { allowSays } from "@neore/ai/utils/permission-options";
import type { UnseenKind, UnseenPiece } from "@neore/ai/utils/unseen-text";
import { markUnseen, REQUEST_KINDS, requestHidesText, unseenName } from "@neore/ai/utils/unseen-text";
import { useMemo } from "react";
import { Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import type { HostPermission, PermissionChoice, PermissionClient } from "./api";
import { allowChoice, declineChoice, isCommandMissing, isPlanMissing } from "./api";
import { planBlocks } from "./plan-blocks";
import type { HostPermissionText } from "./text";
import type { HostPermissionsState, PermissionCardState } from "./use-host-permissions";
import { useHostPermissions } from "./use-host-permissions";

/** The part of the window the requests may take: a long command scrolls inside this, so the message box stays in view. */
const WINDOW_SHARE = 0.5;

/** One piece of an agent's text: plain words, a hidden character written as its code (`U+202E`), or the rest of a text with too many of them. */
const Piece = ({ folded, piece }: { folded: string; piece: UnseenPiece }) => {
    if (piece.kind !== "mark") {
        return (
            <Text>
                {piece.kind === "folded" && <Text style={{ fontStyle: "italic" }}>{`[${folded}] `}</Text>}
                {piece.text}
            </Text>
        );
    }

    return (
        <Text
            accessibilityLabel={unseenName(piece.codePoint)}
            style={{ backgroundColor: piece.alarm ? COLORS.error : COLORS.edge, color: piece.alarm ? "#ffffff" : undefined, fontSize: 11 }}
        >
            {` ${piece.label} `}
        </Text>
    );
};

/**
 * Text an agent wrote, each character nobody would see written as its code in place (`U+202E`) in a piece of text of its own, so a command
 * that has those letters typed in it cannot pass for one. Display only: what is answered is never read back from here. `writingDirection`
 * keeps a right-to-left letter from turning the words around it.
 */
const UnseenPieces = ({ bold, folded, mono, pieces }: { bold?: boolean; folded: string; mono?: boolean; pieces: UnseenPiece[] }) => (
    <Text selectable style={{ fontFamily: mono === true ? "monospace" : undefined, fontSize: bold === true ? 14 : 12, fontWeight: bold === true ? "600" : undefined, writingDirection: "ltr" }}>
        {pieces.map((piece, index) => (
            // eslint-disable-next-line react-x/no-array-index-key -- the pieces of one text never move
            <Piece folded={folded} key={index} piece={piece} />
        ))}
    </Text>
);

const UnseenText = ({ bold, folded, kind, mono, text }: { bold?: boolean; folded: string; kind: UnseenKind; mono?: boolean; text: string }) => {
    const { pieces } = useMemo(() => markUnseen(text, { kind }), [kind, text]);

    return <UnseenPieces bold={bold} folded={folded} mono={mono} pieces={pieces} />;
};

interface AnswerButtonProps {
    hint?: string;
    isDisabled: boolean;
    /** The answer that allows: the one filled button of a card. */
    isFilled?: boolean;
    label: string;
    onPress: () => void;
    tool: string;
}

const AnswerButton = ({ hint, isDisabled, isFilled, label, onPress, tool }: AnswerButtonProps) => (
    <Pressable
        accessibilityHint={hint}
        accessibilityLabel={`${label}: ${tool}`}
        accessibilityRole="button"
        accessibilityState={{ disabled: isDisabled }}
        disabled={isDisabled}
        onPress={onPress}
        style={{
            alignItems: "center",
            backgroundColor: isFilled === true ? COLORS.ink : undefined,
            borderColor: isFilled === true ? COLORS.ink : COLORS.edge,
            borderRadius: 8,
            borderWidth: 1,
            justifyContent: "center",
            minHeight: 44,
            opacity: isDisabled ? 0.5 : 1,
            paddingHorizontal: 16,
        }}
    >
        <Text style={{ color: isFilled === true ? COLORS.paper : undefined, fontWeight: "600" }}>{label}</Text>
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

/** What a person has to know to allow the request, which the Allow button carries too. */
const allowHint = (request: HostPermission, hasHidden: boolean, text: HostPermissionText): string | undefined => {
    const lines = [...hasHidden ? [text.hidden] : [], ...request.resumed === true ? [text.resumed] : []];

    return lines.length === 0 ? undefined : lines.join(" ");
};

/** The line above the buttons, in the agent's words: a plan is started, anything else allowed. */
const meansLine = (request: HostPermission, option: string, text: HostPermissionText): string =>
    fill(request.plan === undefined ? text.allowMeans : text.startMeans, { option });

/** The agent's plan, whole and as it was written: Markdown is not drawn, so nothing in it (a comment, a link's address) can hide. */
const PlanText = ({ folded, plan, title }: { folded: string; plan: string; title: string }) => {
    // Marked before it is cut: what a character means can stand on the other side of the cut.
    const blocks = useMemo(() => planBlocks(markUnseen(plan, { kind: REQUEST_KINDS.plan }).pieces), [plan]);

    return (
        <View style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, gap: 4, padding: 8 }}>
            <Text accessibilityRole="header" style={{ fontSize: 12, fontWeight: "600" }}>
                {title}
            </Text>
            <View>
                {blocks.map((pieces, index) => (
                    // eslint-disable-next-line react-x/no-array-index-key -- the blocks of one plan never move
                    <UnseenPieces folded={folded} key={index} pieces={pieces} />
                ))}
            </View>
        </View>
    );
};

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
    const allowSaid = allow && allowSays(request.options, { command: request.command, kind: request.toolKind, plan: request.plan });
    // The agent's own words for what the allow means: its hidden characters are written out, since they are drawn in a sentence.
    const allowName = allowSaid === undefined ? undefined : markUnseen(allowSaid, { kind: REQUEST_KINDS.options }).plain;
    const note = declineOnlyNote(request, text);
    const isDisabled = !canWrite || card.send !== "idle";
    // A server that does not say leaves it to the card.
    const hasHidden = request.hidesText ?? requestHidesText(request);
    const toolName = markUnseen(request.tool, { kind: REQUEST_KINDS.tool }).plain;

    return (
        <View style={{ borderColor: COLORS.edge, borderRadius: 10, borderWidth: 1, gap: 6, padding: 12 }}>
            <Text style={{ fontSize: 12 }}>{text.asks}</Text>
            <UnseenText bold folded={text.folded} kind={REQUEST_KINDS.tool} text={request.tool} />
            {hasHidden && (
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ color: COLORS.error, fontSize: 12 }}>
                    {text.hidden}
                </Text>
            )}
            {request.target === undefined ? null : <UnseenText folded={text.folded} kind={REQUEST_KINDS.target} mono text={request.target} />}
            {request.command === undefined ? null : <UnseenText folded={text.folded} kind={REQUEST_KINDS.command} mono text={request.command} />}
            {request.plan === undefined ? null : <PlanText folded={text.folded} plan={request.plan} title={text.plan} />}
            {request.folder === undefined ? null : <Text style={{ fontSize: 12 }}>{fill(text.inFolder, { folder: markUnseen(request.folder, { kind: REQUEST_KINDS.folder }).plain })}</Text>}
            {allowName === undefined ? null : <Text style={{ fontSize: 12 }}>{meansLine(request, allowName, text)}</Text>}
            {note === undefined ? null : <Text style={{ fontSize: 12 }}>{note}</Text>}
            {request.resumed === true ? <Text style={{ fontSize: 12 }}>{text.resumed}</Text> : null}
            {card.failure === undefined ? null : <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{card.failure}</Text>}
            {card.send === "sent" ? <Text accessibilityLiveRegion="polite" style={{ fontSize: 12 }}>{text.sent}</Text> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <AnswerButton isDisabled={isDisabled} label={text.decline} onPress={() => onAnswer(declineChoice(request))} tool={toolName} />
                {allow === undefined ? null : <AnswerButton hint={allowHint(request, hasHidden, text)} isDisabled={isDisabled} isFilled label={request.plan === undefined ? text.allow : text.start} onPress={() => onAnswer(allow)} tool={toolName} />}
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
