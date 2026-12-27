/**
 * The way back from a review message (`composeDiffComments`) to the comments in it, so a message sent from the diff can be taken up
 * again as comments, not as a wall of quoted patch. Pure.
 *
 * The message is the only record of the comments, and a person could have typed text of the same shape. So a parse counts only when
 * writing its comments again gives the message itself, to the character; anything else is an ordinary message.
 */
import type { DiffComment, DiffFile, DiffLineRange } from "./diff-comments";
import { composeDiffComments, parsePatchFiles, rangeOf, TRUNCATION_NOTE } from "./diff-comments";
import type { DiffSide } from "./pull-request-diff";

export type SentComment = Omit<DiffComment, "id" | "messageId">;

const INTRO = /^I reviewed the changes you made and have (\d+) comments? on the diff\. Please address (?:it|each one)\.$/u;
const HEADING = /^Comment (\d+) on (.+):$/u;
const WHOLE_FILE = " (the whole file)";
const LINES = /^(.+), lines (\d+)(?:-(\d+))?( \(removed\))?$/u;
const FENCE = /^(`{3,})diff$/u;
const HUNK = /^@@ /u;
const LEFT_OUT = /^… (\d+) more diff lines? not shown$/u;

/** The place a heading names, and its lines when it names some. */
const placeOf = (place: string): { path: string; range?: Pick<DiffLineRange, "from" | "side" | "to"> } | undefined => {
    if (place.endsWith(WHOLE_FILE)) {
        return { path: place.slice(0, -WHOLE_FILE.length) };
    }

    const match = LINES.exec(place);

    if (match === null) {
        return undefined;
    }

    const from = Number(match[2]);
    const side: DiffSide = match[4] === undefined ? "new" : "old";

    return { path: match[1] ?? "", range: { from, side, to: match[3] === undefined ? from : Number(match[3]) } };
};

/** One comment, from the lines between its heading and the next one's. */
const commentOf = (heading: string, body: ReadonlyArray<string>): SentComment | undefined => {
    const place = placeOf(HEADING.exec(heading)?.[2] ?? "");

    if (place === undefined) {
        return undefined;
    }

    if (place.range === undefined) {
        return { path: place.path, text: body.join("\n") };
    }

    const fence = FENCE.exec(body[0] ?? "")?.[1];
    const end = fence === undefined ? -1 : body.indexOf(fence, 1);

    if (end === -1) {
        return undefined;
    }

    const quote = body.slice(1, end);
    const hunk = HUNK.test(quote[0] ?? "") ? (quote[0] ?? "") : "";

    return {
        path: place.path,
        range: { ...place.range, hunk, lineIds: [], quoted: hunk === "" ? quote : quote.slice(1) },
        text: body.slice(end + 1).join("\n"),
    };
};

/** The comments of a review message, or `undefined` when it is not one. `isShortened` says some quoted lines were left out of it. */
export const parseDiffComments = (message: string): { comments: SentComment[]; isShortened: boolean } | undefined => {
    const isShortened = message.endsWith(`\n\n${TRUNCATION_NOTE}`);
    const text = isShortened ? message.slice(0, -(TRUNCATION_NOTE.length + 2)) : message;
    const lines = text.split("\n");
    const count = Number(INTRO.exec(lines[0] ?? "")?.[1] ?? 0);

    if (count === 0) {
        return undefined;
    }

    // Where each comment starts: its own number, in order, after an empty line. A comment that quotes "Comment 3 on …" is caught below.
    const starts: number[] = [];

    for (const [index, line] of lines.entries()) {
        if (lines[index - 1] === "" && Number(HEADING.exec(line)?.[1]) === starts.length + 1) {
            starts.push(index);
        }
    }

    const comments = starts.flatMap((start, index) => {
        const next = starts[index + 1];
        const comment = commentOf(lines[start] ?? "", lines.slice(start + 1, next === undefined ? undefined : next - 1));

        return comment === undefined ? [] : [comment];
    });

    if (comments.length !== count) {
        return undefined;
    }

    const again = composeDiffComments(
        comments.map((comment, index) => {
            return { ...comment, id: String(index), messageId: "" };
        }),
    );

    return again.ok && again.text === text ? { comments, isShortened } : undefined;
};

/**
 * The range as a diff has it, with its marks: consecutive lines at the same numbers, side and hunk, whose text is still what was quoted.
 * A quote that was cut to fit says how many lines it lost: they follow the ones it kept, so it is filled up again.
 */
const locate = (range: DiffLineRange, file: DiffFile): DiffLineRange | undefined => {
    const kept = range.quoted.filter((line) => !LEFT_OUT.test(line));

    if (kept.length === 0) {
        return undefined;
    }

    const count = range.quoted.reduce((sum, line) => sum + Number(LEFT_OUT.exec(line)?.[1] ?? 1), 0);
    const selectable = file.lines.filter((line) => line.selectable);

    for (let start = 0; start + count <= selectable.length; start += 1) {
        if (kept.some((line, index) => selectable[start + index]?.text !== line)) {
            continue;
        }

        const found = rangeOf(selectable.slice(start, start + count));

        if (found?.side === range.side && found.from === range.from && found.to === range.to && found.hunk === range.hunk) {
            return found;
        }
    }

    return undefined;
};

/** A reply a review can have been made on: the files it changed, and their diff when it was kept. */
export interface ReviewedReply {
    id: string;
    patch?: string;
    paths: ReadonlyArray<string>;
}

/**
 * The comments as a draft on the replies they were made on, so those replies' diffs mark their lines again. The review does not say which
 * reply that was: it is the latest (`replies` is newest first) whose diff has the lines as they were quoted. Lines no diff has (a patch
 * too large to keep) keep the quote they were sent with, on the latest reply that changed the file.
 */
export const draftFromSent = (comments: ReadonlyArray<SentComment>, replies: ReadonlyArray<ReviewedReply>): Omit<DiffComment, "id">[] => {
    const patches = new Map<string, DiffFile[]>();
    const fileOf = ({ id, patch }: ReviewedReply, path: string): DiffFile | undefined => {
        const files = patches.get(id) ?? (patch === undefined ? [] : parsePatchFiles(patch));

        patches.set(id, files);

        return files.find((file) => file.path === path);
    };

    return comments.map((comment) => {
        const { path, range } = comment;
        const changed = replies.filter((reply) => reply.paths.includes(path));

        if (range !== undefined) {
            for (const reply of changed) {
                const file = fileOf(reply, path);
                const found = file && locate(range, file);

                if (found !== undefined) {
                    return { ...comment, messageId: reply.id, range: found };
                }
            }
        }

        return { ...comment, messageId: changed[0]?.id ?? "" };
    });
};
