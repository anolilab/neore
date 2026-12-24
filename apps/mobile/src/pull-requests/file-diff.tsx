import type { PullRequestFile, ReviewThread } from "@neore/backend/source-control/types";
import type { DiffLineKind } from "@neore/client-runtime";
import { diffLineTarget } from "@neore/client-runtime";
import type { ReactElement } from "react";
import { useState } from "react";
import { FlatList, Platform, Pressable, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { useWriteControl } from "@/offline/offline-context";

import { DraftCard, ThreadCard } from "./comments";
import type { CommentPlace } from "./review-api";
import type { DiffRow } from "./review-rules";
import { fileDiff, stepLine } from "./review-rules";
import { reviewText } from "./review-text";
import { BUTTON, QUIET_BUTTON, SMALL } from "./styles";
import type { ReviewState } from "./use-review";

const LINE_COLOR: Record<DiffLineKind, string | undefined> = { add: "#dcfce7", context: undefined, hunk: COLORS.line, meta: COLORS.line, remove: "#fee2e2" };

const CODE_FONT = Platform.select({ default: "monospace", ios: "Menlo" });

const lineWords = ({ line }: DiffRow): string => {
    const text = reviewText();
    const target = diffLineTarget(line);

    if (target === null) {
        return "";
    }

    if (line.kind === "add") {
        return fill(text.lineAdded, { line: target.line });
    }

    return fill(target.side === "old" ? text.lineRemoved : text.line, { line: target.line });
};

const DiffLine = ({ isOff, isSelected, onSelect, row }: { isOff: boolean; isSelected: boolean; onSelect: (key: string) => void; row: DiffRow }) => {
    const { key, line } = row;
    const colored = LINE_COLOR[line.kind];
    const code = (
        <Text style={{ ...colored !== undefined && { color: COLORS.ink }, fontFamily: CODE_FONT, fontSize: 12 }}>
            {key === undefined ? line.text : `${String(line.newLine ?? line.oldLine ?? "")} ${line.text}`}
        </Text>
    );
    const style = { backgroundColor: colored, borderColor: isSelected ? COLORS.ink : "transparent", borderWidth: 1, paddingHorizontal: 8, paddingVertical: 4 };

    if (key === undefined) {
        return <View style={style}>{code}</View>;
    }

    return (
        <Pressable
            accessibilityLabel={`${lineWords(row)}: ${line.text.slice(1)}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: isOff, selected: isSelected }}
            disabled={isOff}
            onPress={() => onSelect(key)}
            style={style}
        >
            {code}
        </Pressable>
    );
};

/**
 * What to do with the line chosen in the diff. Lines of code are less than 44 pt high, so the choice can be moved here line by line with
 * controls that are.
 */
const LineBar = ({ onClose, onComment, onStep, row }: { onClose: () => void; onComment: () => void; onStep: (step: -1 | 1) => void; row: DiffRow }) => {
    const text = reviewText();

    return (
        <View style={{ borderColor: COLORS.line, borderTopWidth: 1, gap: 8, padding: 12 }}>
            <Text accessibilityLiveRegion="polite">{lineWords(row)}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Pressable accessibilityLabel={text.previousLine} accessibilityRole="button" onPress={() => onStep(-1)} style={{ ...QUIET_BUTTON, minWidth: 44 }}>
                    <Text>↑</Text>
                </Pressable>
                <Pressable accessibilityLabel={text.nextLine} accessibilityRole="button" onPress={() => onStep(1)} style={{ ...QUIET_BUTTON, minWidth: 44 }}>
                    <Text>↓</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={onComment} style={BUTTON}>
                    <Text style={{ color: COLORS.paper }}>{text.comment}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={onClose} style={QUIET_BUTTON}>
                    <Text>{text.cancel}</Text>
                </Pressable>
            </View>
        </View>
    );
};

const placeOf = (row: DiffRow, path: string, commitId: string): CommentPlace | undefined => {
    const target = diffLineTarget(row.line);

    return target === null ? undefined : { ...target, commitId, path, startLine: null };
};

/** One file's diff, with the conversations and the person's own comments under their lines. */
export const FileDiffView = ({
    canComment,
    file,
    header,
    headSha,
    review,
    threads,
}: {
    canComment: boolean;
    file: PullRequestFile;
    header: ReactElement;
    headSha: string;
    review: ReviewState;
    threads: ReadonlyArray<ReviewThread>;
}) => {
    const text = reviewText();
    const control = useWriteControl("composer");
    const [selected, setSelected] = useState<string | undefined>();
    const { draft } = review;
    const { apart, rows } = fileDiff(file, threads, draft, headSha);
    const isOff = control.disabled || !canComment;
    const chosen = isOff || selected === undefined ? undefined : rows.find((row) => row.key === selected);
    const cardsOf = (row: Pick<DiffRow, "drafts" | "threads">) => (
        <>
            {row.threads.map((thread) => <ThreadCard key={thread.id} thread={thread} />)}
            {draft ? row.drafts.map((comment) => <DraftCard comment={comment} draft={draft} key={comment.id} review={review} />) : null}
        </>
    );
    const comment = (row: DiffRow): void => {
        const place = placeOf(row, file.path, headSha);

        if (place !== undefined) {
            review.setComposer({ body: "", error: undefined, place });
            setSelected(undefined);
        }
    };

    return (
        <View style={{ flex: 1 }}>
            <FlatList
                data={rows}
                extraData={selected}
                keyExtractor={(row, index) => row.key ?? `line-${String(index)}`}
                ListHeaderComponent={(
                    <>
                        {header}
                        {file.patchState === "full" ? null : <Text style={{ ...SMALL, padding: 16 }}>{text.patches[file.patchState]}</Text>}
                        {control.reason === undefined ? null : <Text style={{ ...SMALL, padding: 16 }}>{control.reason}</Text>}
                        {apart.drafts.length + apart.threads.length > 0 ? <Text style={{ ...SMALL, paddingHorizontal: 16 }}>{text.apart}</Text> : null}
                        {cardsOf(apart)}
                    </>
                )}
                renderItem={({ item }) => (
                    <>
                        <DiffLine isOff={isOff} isSelected={selected !== undefined && item.key === selected} onSelect={setSelected} row={item} />
                        {cardsOf(item)}
                    </>
                )}
                style={{ flex: 1 }}
            />
            {chosen === undefined || selected === undefined
                ? null
                : (
                    <LineBar
                        onClose={() => setSelected(undefined)}
                        onComment={() => comment(chosen)}
                        onStep={(step) => setSelected(stepLine(rows, selected, step))}
                        row={chosen}
                    />
                )}
        </View>
    );
};
