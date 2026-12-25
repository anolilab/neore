/**
 * The ordinary screen as one frame, from top to bottom: the transcript (or a list), the messages that wait, a line that says
 * in words what is going on, the message being written, and the status line. Pure.
 */
import type { Composer } from "./composer";
import { layoutComposer } from "./composer";
import type { Conversation } from "./conversation";
import type { Panel } from "./panel";
import type { Frame } from "./screen";
import type { Line, Role, Span } from "./style";
import { span } from "./style";
import { fit, label, widthOf } from "./text";
import type { TranscriptOptions, TranscriptView } from "./transcript-view";
import { readable } from "./transcript-view";

const PROMPT = "> ";

export interface ViewState {
    branch: string | undefined;
    composer: Composer;
    conversation: Conversation;
    folder: string;
    /** One line of this program's own: what is going on, or an answer to a key. */
    message: { role: Role; text: string };
    panel: Panel | undefined;
    queue: ReadonlyArray<string>;
    transcript: TranscriptOptions;
    view: TranscriptView;
}

/** A word that is not ours in the status line: short, and without the mark that parts the fields. */
const field = (text: string, limit: number): string => label(text, limit).replaceAll("|", "/");

const share = (used: number, size: number): string => `${String(Math.min(999, Math.round((used / size) * 100)))}%`;

/** The status line: as many fields as fit, the ones that matter most first. */
const statusLine = (
    { branch, conversation, folder, transcript }: Pick<ViewState, "branch" | "conversation" | "folder" | "transcript">,
    columns: number,
): Line => {
    const current = (category: string): string | undefined => {
        const setting = conversation.setting(category);
        const name = setting?.choices.find((choice) => choice.value === setting.current)?.name ?? setting?.current;

        return name === undefined ? undefined : readable(name, transcript);
    };
    const { usage } = conversation;
    const model = current("model");
    const mode = current("mode");
    const fields = [
        model === undefined ? undefined : `model ${field(model, 32)}`,
        usage === undefined ? undefined : `context ${share(usage.used, usage.size)}`,
        mode === undefined ? undefined : `mode ${field(mode, 24)}`,
        branch === undefined ? undefined : `branch ${field(branch, 40)}`,
        `folder ${field(folder, 200)}`,
        usage?.cost === undefined ? undefined : `$${usage.cost.toFixed(2)}`,
    ].filter((text) => text !== undefined);
    let line = "";

    for (const text of fields) {
        const next = line === "" ? text : `${line} | ${text}`;

        if (widthOf(next) <= columns) {
            line = next;
        } else if (line === "") {
            line = fit(text, columns);
        }
    }

    return [span(line, "dim")];
};

const queueRows = (queue: ReadonlyArray<string>, columns: number, limit: number): Span[][] => {
    if (limit === 0 || queue.length === 0) {
        return [];
    }

    const shown = queue.slice(0, queue.length > limit ? limit - 1 : limit).map((text) => {
        const words = fit(label(text, 300), columns - 7);

        return [span("queued ", "warn"), span(words)];
    });

    return queue.length > shown.length ? [...shown, [span(`${String(queue.length - shown.length)} more queued`, "warn")]] : shown;
};

/** The heights of the parts, which always add up to the screen's rows. */
export const viewFrame = (state: ViewState, columns: number, rows: number): Frame => {
    const { composer, conversation, message, panel, queue, transcript, view } = state;
    const layout = layoutComposer(composer.text, composer.cursor, Math.max(2, columns - PROMPT.length));
    const composerHeight = Math.max(1, Math.min(layout.rows.length, Math.floor(rows / 3)));
    const waiting = queueRows(queue, columns, rows < 12 ? 1 : 3);
    const height = Math.max(0, rows - composerHeight - 2 - waiting.length);
    const window = view.window(conversation.blocks, columns, height, transcript);
    const body = panel ? panel.frame(columns, height) : window.rows;
    const below = !panel && window.hasMore ? " more below, Ctrl-End " : "";
    const said = ` ${fit(message.text, Math.max(0, columns - 4 - below.length))} `;
    const top = Math.max(0, Math.min(layout.row - Math.floor(composerHeight / 2), layout.rows.length - composerHeight));
    const written = layout.rows.slice(top, top + composerHeight).map((row, index) => [span(top + index === 0 ? PROMPT : "  ", "accent"), span(row.text)]);
    const rule = "-".repeat(Math.max(0, columns - 2 - widthOf(said) - below.length));
    const all: Line[] = [
        ...body,
        ...Array.from({ length: Math.max(0, height - body.length) }, () => []),
        ...waiting,
        [span("--", "dim"), span(said, message.role), span(rule, "dim"), span(below, "warn")],
        ...written,
        statusLine(state, columns),
    ];
    const extra = Math.max(0, all.length - rows);

    return {
        // A list takes the keys, so the cursor is not in the message then.
        ...(!panel && { cursor: { column: PROMPT.length + layout.column, row: height + waiting.length + 1 + layout.row - top - extra } }),
        rows: all.slice(extra),
    };
};
