import type { DiffFileLine } from "@neore/client-runtime";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AccessibilityInfo, FlatList, Pressable, Text, View } from "react-native";

import { useWriteControl } from "../../offline/offline-context";
import { settleQuietly } from "../../offline/quietly";
import { reviewText } from "../../pull-requests/review-text";
import { CODE_FONT } from "../../pull-requests/styles";
import { fill } from "../collections/text";
import type { AgentPatches, OpenedDiff, PatchState } from "./agent-patches";
import { patchStateOf, useAgentPatches } from "./agent-patches";
import { useChangesColors } from "./colors";
import { CommentCard, CommentDialog, QuietButton } from "./comment-parts";
import { diffCommentsText } from "./comments-text";
import type { DiffComments } from "./diff-comments-store";
import { useChatComments } from "./diff-comments-store";
import { DiffFooter } from "./diff-footer";
import type { AgentFileDiff } from "./file-diff";
import { agentFileDiff, shownLine } from "./file-diff";
import type { LineSelection } from "./selection";
import { isSelected, pickLine } from "./selection";
import type { AgentChangesText } from "./text";
import { agentChangesText } from "./text";

const lineWords = ({ kind, newNumber, oldNumber }: DiffFileLine): string => {
    const text = reviewText();

    if (kind === "add") {
        return fill(text.lineAdded, { line: newNumber ?? "" });
    }

    return fill(kind === "remove" ? text.lineRemoved : text.line, { line: newNumber ?? oldNumber ?? "" });
};

const DiffRow = ({ digits, isChosen, line, onPress }: { digits: number; isChosen: boolean; line: DiffFileLine; onPress: () => void }) => {
    const colors = useChangesColors();
    const { left, text } = shownLine(line.text);
    const cut = left === 0 ? "" : ` ${fill(agentChangesText().cut, { count: left })}`;
    const background = { add: colors.added, context: undefined, header: colors.quiet, hunk: colors.quiet, remove: colors.removed }[line.kind];
    const style = { backgroundColor: background, borderColor: isChosen ? colors.text : "transparent", borderLeftWidth: 4, paddingHorizontal: 4, paddingVertical: 2 };
    const code = { color: colors.text, fontFamily: CODE_FONT, fontSize: 12 };

    if (!line.selectable) {
        return (
            <View accessibilityLabel={text} accessible style={style}>
                <Text style={code}>{text}</Text>
            </View>
        );
    }

    return (
        <Pressable
            accessibilityLabel={`${lineWords(line)}: ${text.slice(1)}${cut}`}
            accessibilityRole="button"
            accessibilityState={{ selected: isChosen }}
            onPress={onPress}
            style={style}
        >
            <Text style={{ ...code, fontWeight: isChosen ? "700" : "400" }}>{`${String(line.newNumber ?? line.oldNumber ?? "").padStart(digits)} ${text}${cut}`}</Text>
        </Pressable>
    );
};

/** Why there is no diff on screen. `canRetry`: asking again can help. */
const noticeOf = (kind: Exclude<PatchState["kind"], "patch"> | "tooLarge", isOffline: boolean, text: AgentChangesText): { canRetry: boolean; words: string } => {
    if (isOffline && kind !== "none" && kind !== "refused" && kind !== "tooLarge") {
        return { canRetry: false, words: text.offline };
    }

    return { canRetry: kind === "failed" || kind === "unsupported", words: text[kind] };
};

const Notice = ({ onRetry, words }: { onRetry?: () => void; words: string }) => {
    const colors = useChangesColors();

    // iOS has no live regions: what became of the read is said.
    useEffect(() => {
        AccessibilityInfo.announceForAccessibility(words);
    }, [words]);

    return (
        <View style={{ alignItems: "flex-start", gap: 12, padding: 16 }}>
            <Text style={{ color: colors.text }}>{words}</Text>
            {onRetry && (
                <Pressable
                    accessibilityRole="button"
                    onPress={onRetry}
                    style={{ borderColor: colors.edge, borderRadius: 8, borderWidth: 1, justifyContent: "center", minHeight: 44, paddingHorizontal: 16 }}
                >
                    <Text style={{ color: colors.text }}>{agentChangesText().retry}</Text>
                </Pressable>
            )}
        </View>
    );
};

const StepButton = ({ label, onPress }: { label: string; onPress: (() => void) | undefined }) => {
    const colors = useChangesColors();

    return (
        <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: onPress === undefined }}
            disabled={onPress === undefined}
            onPress={onPress}
            style={{
                alignItems: "center",
                borderColor: colors.edge,
                borderRadius: 8,
                borderWidth: 1,
                flexGrow: 1,
                justifyContent: "center",
                minHeight: 44,
                opacity: onPress === undefined ? 0.5 : 1,
                paddingHorizontal: 16,
            }}
        >
            <Text style={{ color: colors.text }}>{label}</Text>
        </Pressable>
    );
};

/** The file on screen, with the way to the ones before and after it. */
const FileHeader = ({ change, onOpen, opened }: { change: AgentFileDiff["change"] | undefined; onOpen: (path: string) => void; opened: OpenedDiff }) => {
    const text = reviewText();
    const colors = useChangesColors();
    const { files } = opened.changes;
    const index = files.findIndex((file) => file.path === opened.path);
    const file = files[index];
    const before = files[index - 1];
    const after = files[index + 1];

    return (
        <View style={{ gap: 8, padding: 16 }}>
            {files.length > 1 && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <StepButton label={text.previousFile} onPress={before && (() => onOpen(before.path))} />
                    <StepButton label={text.nextFile} onPress={after && (() => onOpen(after.path))} />
                </View>
            )}
            <Text style={{ color: colors.muted, fontSize: 12 }}>{fill(text.filePosition, { position: index + 1, total: files.length })}</Text>
            <Text accessibilityRole="header" style={{ color: colors.text, fontWeight: "600" }}>
                {opened.path}
            </Text>
            {file && (
                <Text accessibilityLabel={fill(agentChangesText().lineCounts, { added: file.added, removed: file.removed })} style={{ color: colors.muted, fontSize: 12 }}>
                    {[...change === undefined ? [] : [text.fileStates[change]], `+${String(file.added)} −${String(file.removed)}`].join(" · ")}
                </Text>
            )}
        </View>
    );
};

/** A large patch takes 10 ms and more to read: not again for each change of the store. */
const useFileDiff = (patch: string | undefined, path: string | undefined): AgentFileDiff | undefined =>
    useMemo(() => {
        if (patch === undefined || path === undefined) {
            return undefined;
        }

        return agentFileDiff(patch, path);
    }, [patch, path]);

/** The file on screen: its lines to choose from, and the comments under the lines they are on. */
const OpenedFile = ({ comments, diff, notice, onLeave, onOpen, opened }: {
    comments: DiffComments;
    diff: AgentFileDiff | undefined;
    notice: ReactElement;
    onLeave: () => void;
    onOpen: (path: string) => void;
    opened: OpenedDiff;
}) => {
    const colors = useChangesColors();
    const control = useWriteControl("composer");
    const [selection, setSelection] = useState<LineSelection>();
    const { messageId, path, threadId } = opened;
    const { comments: drafted } = useChatComments(comments, threadId);
    const lines = diff?.lines ?? [];
    const own = drafted.filter((comment) => comment.messageId === messageId && comment.path === path);
    const cardsOf = (lineId: string | undefined) =>
        own
            .filter((comment) => comment.range?.lineIds.at(-1) === lineId)
            .map((comment) => <CommentCard chat={threadId} comment={comment} comments={comments} key={comment.id} />);

    return (
        <View style={{ backgroundColor: colors.surface, flex: 1 }}>
            <FlatList
                data={lines}
                extraData={[selection, drafted]}
                keyExtractor={(line) => line.id}
                ListEmptyComponent={notice}
                ListHeaderComponent={(
                    <>
                        <FileHeader change={diff?.change} onOpen={onOpen} opened={opened} />
                        <View style={{ alignItems: "flex-start", gap: 8, paddingBottom: 16, paddingHorizontal: 16 }}>
                            <QuietButton isOff={control.disabled} label={diffCommentsText().commentFile} onPress={() => comments.start(threadId, { messageId, path })} />
                            {control.reason !== undefined && <Text style={{ color: colors.muted, fontSize: 12 }}>{control.reason}</Text>}
                        </View>
                        {cardsOf(undefined)}
                    </>
                )}
                renderItem={({ index, item }) => (
                    <>
                        <DiffRow
                            digits={diff?.digits ?? 0}
                            isChosen={selection !== undefined && isSelected(selection, index)}
                            line={item}
                            onPress={() => setSelection((current) => pickLine(lines, current, index))}
                        />
                        {cardsOf(item.id)}
                    </>
                )}
                style={{ flex: 1 }}
            />
            <DiffFooter
                chat={threadId}
                comments={comments}
                isOff={control.disabled}
                lines={lines}
                onChange={setSelection}
                onComment={(range) => {
                    comments.start(threadId, { messageId, path, range });
                    setSelection(undefined);
                }}
                onLeave={onLeave}
                reason={control.reason}
                selection={selection}
            />
            <CommentDialog chat={threadId} comments={comments} />
        </View>
    );
};

/** One file of what a turn on the person's computer changed. `refreshTick` moves when the phone is back online: what did not load is asked for again. */
export const AgentDiff = ({ comments, isOffline, onLeave, onRead, onRefused, patches, refreshTick }: {
    comments: DiffComments;
    isOffline: boolean;
    /** Back to the chat, where the comments are sent. */
    onLeave: () => void;
    onRead: () => void;
    onRefused: (threadId: string) => void;
    patches: AgentPatches;
    refreshTick: number;
}) => {
    const text = agentChangesText();
    const colors = useChangesColors();
    const { opened, patches: loaded } = useAgentPatches(patches);
    const rowId = opened?.changes.patchRowId;
    const threadId = opened?.threadId;

    // False again when the store let the patch go while its diff is open: it is asked for anew.
    const isKnown = rowId !== undefined && loaded.has(rowId);

    const load = useCallback(async (): Promise<void> => {
        if (threadId === undefined || rowId === undefined) {
            return;
        }

        const kind = await patches.load(threadId, rowId);

        if (kind === "refused") {
            onRefused(threadId);
        } else if (kind === "none" || kind === "patch") {
            onRead();
        }
    }, [onRead, onRefused, patches, rowId, threadId]);

    useEffect(() => {
        settleQuietly(load());
    }, [isKnown, load, refreshTick]);

    const state = opened && patchStateOf(opened.changes, loaded);
    const patch = state?.kind === "patch" ? state.patch : undefined;
    const diff = useFileDiff(patch, opened?.path);

    if (opened === undefined || state === undefined) {
        return (
            <View style={{ backgroundColor: colors.surface, flex: 1 }}>
                <Notice words={text.gone} />
            </View>
        );
    }

    const notice = state.kind === "patch" ? { canRetry: false, words: text.noLines } : noticeOf(state.kind, isOffline, text);

    return (
        <OpenedFile
            comments={comments}
            diff={diff}
            // Another file starts at its top, with nothing chosen.
            key={opened.path}
            notice={<Notice onRetry={notice.canRetry ? () => settleQuietly(load()) : undefined} words={notice.words} />}
            onLeave={onLeave}
            onOpen={(next) => patches.open({ ...opened, path: next })}
            opened={opened}
        />
    );
};
