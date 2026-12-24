import type { ReviewThread } from "@neore/backend/source-control/types";
import { Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";

import { reviewText } from "./review-text";
import { SMALL } from "./styles";

const CARD = { borderColor: COLORS.line, borderRadius: 8, borderWidth: 1, gap: 8, marginHorizontal: 16, marginVertical: 4, padding: 12 } as const;

const placeWords = ({ line, path, side }: { line: number | null; path: string; side: "new" | "old" }): string => {
    if (line === null) {
        return path;
    }

    const text = reviewText();

    return fill(side === "old" ? text.placeOld : text.place, { line, path });
};

/** One conversation on the host, to read. Its comments are shown as plain text. */
export const ThreadCard = ({ thread }: { thread: ReviewThread }) => {
    const text = reviewText();
    const isCut = thread.commentsComplete === false || (thread.commentCount ?? 0) > thread.comments.length;

    return (
        <View style={CARD}>
            <Text style={SMALL}>
                {[placeWords(thread), ...thread.isResolved ? [text.resolved] : [], ...thread.isOutdated ? [text.outdated] : []].join(" · ")}
            </Text>
            {thread.comments.map((comment) => (
                <View accessible key={comment.id} style={{ gap: 2 }}>
                    <Text style={{ ...SMALL, fontWeight: "600" }}>{`${comment.authorLogin} · ${new Date(comment.createdAt).toLocaleString()}`}</Text>
                    <Text>{comment.body}</Text>
                </View>
            ))}
            {isCut ? <Text style={SMALL}>{text.threadCut}</Text> : null}
        </View>
    );
};
