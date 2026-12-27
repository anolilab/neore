import type { DiffFileLine } from "@neore/client-runtime";
import { useCallback, useEffect, useMemo } from "react";
import { AccessibilityInfo, FlatList, Pressable, Text, View } from "react-native";

import { settleQuietly } from "../../offline/quietly";
import { reviewText } from "../../pull-requests/review-text";
import { CODE_FONT } from "../../pull-requests/styles";
import { fill } from "../collections/text";
import type { AgentPatches, OpenedDiff, PatchState } from "./agent-patches";
import { patchStateOf, useAgentPatches } from "./agent-patches";
import { useChangesColors } from "./colors";
import type { AgentFileDiff } from "./file-diff";
import { agentFileDiff, shownLine } from "./file-diff";
import type { AgentChangesText } from "./text";
import { agentChangesText } from "./text";

const lineWords = ({ kind, newNumber, oldNumber }: DiffFileLine): string => {
    const text = reviewText();

    if (kind === "add") {
        return fill(text.lineAdded, { line: newNumber ?? "" });
    }

    return fill(kind === "remove" ? text.lineRemoved : text.line, { line: newNumber ?? oldNumber ?? "" });
};

const DiffRow = ({ digits, line }: { digits: number; line: DiffFileLine }) => {
    const colors = useChangesColors();
    const { left, text } = shownLine(line.text);
    const cut = left === 0 ? "" : ` ${fill(agentChangesText().cut, { count: left })}`;
    const background = { add: colors.added, context: undefined, header: colors.quiet, hunk: colors.quiet, remove: colors.removed }[line.kind];

    return (
        <View
            accessibilityLabel={line.selectable ? `${lineWords(line)}: ${text.slice(1)}${cut}` : text}
            accessible
            style={{ backgroundColor: background, paddingHorizontal: 8, paddingVertical: 2 }}
        >
            <Text style={{ color: colors.text, fontFamily: CODE_FONT, fontSize: 12 }}>
                {line.selectable ? `${String(line.newNumber ?? line.oldNumber ?? "").padStart(digits)} ${text}${cut}` : text}
            </Text>
        </View>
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
                <Text accessibilityLabel={fill(agentChangesText().lineCounts, file)} style={{ color: colors.muted, fontSize: 12 }}>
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

/** One file of what a turn on the person's computer changed. `refreshTick` moves when the phone is back online: what did not load is asked for again. */
export const AgentDiff = ({ isOffline, onRead, onRefused, patches, refreshTick }: { isOffline: boolean; onRead: () => void; onRefused: (threadId: string) => void; patches: AgentPatches; refreshTick: number }) => {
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
        <FlatList
            data={diff?.lines ?? []}
            // Another file starts at its top.
            key={opened.path}
            keyExtractor={(line) => line.id}
            ListEmptyComponent={<Notice onRetry={notice.canRetry ? () => settleQuietly(load()) : undefined} words={notice.words} />}
            ListHeaderComponent={<FileHeader change={diff?.change} onOpen={(next) => patches.open({ ...opened, path: next })} opened={opened} />}
            renderItem={({ item }) => <DiffRow digits={diff?.digits ?? 0} line={item} />}
            style={{ backgroundColor: colors.surface, flex: 1 }}
        />
    );
};
