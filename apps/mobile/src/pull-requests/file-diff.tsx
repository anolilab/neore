import type { PullRequestFile, ReviewThread } from "@neore/backend/source-control/types";
import type { DiffLineKind } from "@neore/client-runtime";
import { diffLineTarget } from "@neore/client-runtime";
import type { ReactElement } from "react";
import { FlatList, Platform, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";

import { ThreadCard } from "./comments";
import type { DiffRow } from "./review-rules";
import { fileDiff } from "./review-rules";
import { reviewText } from "./review-text";
import { SMALL } from "./styles";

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

const DiffLine = ({ row }: { row: DiffRow }) => {
    const { key, line } = row;
    const colored = LINE_COLOR[line.kind];
    const code = (
        <Text style={{ ...colored !== undefined && { color: COLORS.ink }, fontFamily: CODE_FONT, fontSize: 12 }}>
            {key === undefined ? line.text : `${String(line.newLine ?? line.oldLine ?? "")} ${line.text}`}
        </Text>
    );
    const style = { backgroundColor: colored, paddingHorizontal: 8, paddingVertical: 4 };

    if (key === undefined) {
        return <View style={style}>{code}</View>;
    }

    return (
        <View accessibilityLabel={`${lineWords(row)}: ${line.text.slice(1)}`} accessible style={style}>
            {code}
        </View>
    );
};

/** One file's diff, with the conversations under their lines. */
export const FileDiffView = ({ file, header, threads }: { file: PullRequestFile; header: ReactElement; threads: ReadonlyArray<ReviewThread> }) => {
    const text = reviewText();
    const { apart, rows } = fileDiff(file, threads);

    return (
        <FlatList
            data={rows}
            keyExtractor={(row, index) => row.key ?? `line-${String(index)}`}
            ListHeaderComponent={(
                <>
                    {header}
                    {file.patchState === "full" ? null : <Text style={{ ...SMALL, padding: 16 }}>{text.patches[file.patchState]}</Text>}
                    {apart.threads.length > 0 ? <Text style={{ ...SMALL, paddingHorizontal: 16 }}>{text.apart}</Text> : null}
                    {apart.threads.map((thread) => <ThreadCard key={thread.id} thread={thread} />)}
                </>
            )}
            renderItem={({ item }) => (
                <>
                    <DiffLine row={item} />
                    {item.threads.map((thread) => <ThreadCard key={thread.id} thread={thread} />)}
                </>
            )}
        />
    );
};
