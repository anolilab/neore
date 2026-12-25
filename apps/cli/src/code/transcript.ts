/**
 * What `neore code` shows of the agent's words. Everything that comes from the agent (the model's text, a tool's title, the
 * agent's diagnostics) passes through here: control characters are removed, key values are replaced, and on a terminal where
 * a person can be asked something every row of it starts with a gutter, so a row without the gutter is always this program's
 * own. Without that, model text could print a copy of a question and have a typed answer count for the real one.
 */
import type { Writer } from "../render";
import { oneLine, terminalText } from "../render";
import { isRecord } from "./acp";
import { reveal, widestCells } from "./tui/text";

export const GUTTER = "| ";
/** The gutter of a row that goes on with the line above it, where the terminal would have wrapped it to a row of nobody's. */
const CONTINUED = "|+";
/** A tab ends at most this many cells further. */
const TAB_CELLS = 8;

/** Values shorter than this are not removed: they would also remove ordinary words. The agent's `MIN_SECRET_CHARS` (`agent/secrets.rs`). */
const MIN_SECRET_CHARS = 4;
const REMOVED = "[secret removed]";
const SHOWN_TITLE_CHARS = 200;

/** Replaces secret values in text that arrives in pieces: the last `longest - 1` characters wait, so a value split between two pieces is still found. */
export class Redactor {
    private held = "";

    private readonly secrets: string[];

    public constructor(values: ReadonlyArray<string>) {
        // The longest first, so a key that holds a shorter one is removed whole (as the agent's `Scrubber::new` does).
        this.secrets = [...new Set(values.filter((value) => [...value].length >= MIN_SECRET_CHARS))].toSorted((a, b) => b.length - a.length);
    }

    /** `text` with every secret removed, at once. */
    public whole(text: string): string {
        let shown = text;

        for (const secret of this.secrets) {
            shown = shown.split(secret).join(REMOVED);
        }

        return shown;
    }

    /** What can be shown of `held + text` now; the rest waits for the next piece or `flush`. */
    public accept(text: string): string {
        const all = this.whole(this.held + text);
        const keep = Math.min(all.length, (this.secrets[0]?.length ?? 1) - 1);

        this.held = all.slice(all.length - keep);

        return all.slice(0, all.length - keep);
    }

    public flush(): string {
        const rest = this.held;

        this.held = "";

        return rest;
    }
}

/** One stream of agent text: cleaned, redacted and, with a gutter, marked line by line. */
class Channel {
    /** The cells the open row has already; 0 at the start of a line. */
    private used = 0;

    private readonly redactor: Redactor;

    public constructor(
        private readonly writer: Writer,
        secrets: ReadonlyArray<string>,
        private readonly hasGutter: boolean,
    ) {
        this.redactor = new Redactor(secrets);
    }

    public show(text: string): void {
        if (text === "") {
            return;
        }

        if (!this.hasGutter) {
            this.used = text.endsWith("\n") ? 0 : 1;
            this.writer.write(text);

            return;
        }

        const { shown, used } = markRows(text, this.used, this.writer.columns);

        this.used = used;
        this.writer.write(shown);
    }

    public write(text: string): void {
        this.show(this.redactor.accept(terminalText(text)));
    }

    /** Shows what is held back and ends an open line. */
    public endLine(): void {
        this.show(this.redactor.flush());

        if (this.used > 0) {
            this.writer.write("\n");
            this.used = 0;
        }
    }
}

/**
 * `text` with the gutter at the start of every row, going on where a row has `from` cells already. A line longer than the
 * terminal is wide is broken here, with a gutter of its own, since the terminal would begin the next row with bare text.
 */
const markRows = (text: string, from: number, columns = Infinity): { shown: string; used: number } => {
    const lines = text.split("\n");
    const last = lines.length - 1;
    let used = from;
    let shown = "";

    for (const [index, line] of lines.entries()) {
        if (used === 0 && (line !== "" || index < last)) {
            shown += GUTTER;
            used = GUTTER.length;
        }

        for (const cell of widestCells(line)) {
            const width = cell.text === "\t" ? TAB_CELLS : cell.width;

            if (used > CONTINUED.length && used + width > columns) {
                shown += `\n${CONTINUED}`;
                used = CONTINUED.length;
            }

            shown += cell.text;
            used += width;
        }

        if (index < last) {
            shown += "\n";
            used = 0;
        }
    }

    return { shown, used };
};

export interface TranscriptOptions {
    /** Dims a line of this program's own. */
    dim: (text: string) => string;
    /** Mark every line of agent text with the gutter (a person is there to be asked). */
    hasGutter: boolean;
    /** True once whatever reads standard output has gone. */
    isReaderGone: () => boolean;
    secrets: ReadonlyArray<string>;
    stderr: Writer;
    stdout: Writer;
}

export class Transcript {
    private readonly answerChannel: Channel;

    private readonly diagnostics: Channel;

    private readonly redactor: Redactor;

    private toolTitles = new Map<string, string>();

    public constructor(private readonly options: TranscriptOptions) {
        this.answerChannel = new Channel(options.stdout, options.secrets, options.hasGutter);
        this.diagnostics = new Channel(options.stderr, options.secrets, options.hasGutter);
        this.redactor = new Redactor(options.secrets);
    }

    /** One title or word of the agent on a single line, cleaned. */
    public inline(text: string, limit = SHOWN_TITLE_CHARS): string {
        return oneLine(this.redactor.whole(text), limit);
    }

    /** A piece of the agent's standard error. */
    public diagnostic(text: string): void {
        this.diagnostics.write(text);
    }

    /** A line of this program's own on standard error. It starts on a line of its own, even after unfinished agent text. */
    public note(line: string): void {
        this.diagnostics.endLine();

        if (this.options.stdout.isTTY === true) {
            this.answerChannel.endLine();
        }

        this.options.stderr.write(`${line}\n`);
    }

    /**
     * Agent text shown on standard error for the person to read before answering, each line marked by the gutter. Nothing is
     * taken out of it but the keys: a character nobody could see is spelled out.
     */
    public quote(text: string): void {
        const { stderr } = this.options;

        const { text: revealed } = reveal(this.redactor.whole(text));

        stderr.write(markRows(`${revealed}\n`, 0, stderr.columns).shown);
    }

    /** A `session/update` from the agent. */
    public update(update: Record<string, unknown>): void {
        const kind = typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : "";
        const { content } = update;
        const id = typeof update["toolCallId"] === "string" ? update["toolCallId"] : "";

        if (kind === "agent_message_chunk" && isRecord(content) && typeof content["text"] === "string") {
            if (!this.options.isReaderGone()) {
                this.answerChannel.write(content["text"]);
            }
        } else if (kind === "tool_call") {
            const title = this.inline(typeof update["title"] === "string" ? update["title"] : "a tool");

            this.toolTitles.set(id, title);
            this.note(this.options.dim(`tool: ${title}`));
        } else if (kind === "tool_call_update" && update["status"] === "failed") {
            this.note(this.options.dim(`tool failed: ${this.toolTitles.get(id) ?? "a tool"}`));
        }
    }

    /** The turn is over: show what is held back and end the open line. */
    public endTurn(): void {
        if (!this.options.isReaderGone()) {
            this.answerChannel.endLine();
        }

        this.toolTitles = new Map();
    }

    /** The agent is gone: show what is left of its standard error. */
    public endDiagnostics(): void {
        this.diagnostics.endLine();
    }
}
