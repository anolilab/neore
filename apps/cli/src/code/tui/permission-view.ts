/**
 * The question a person answers before the agent does something. It takes the whole screen, so nothing can stand beside it or
 * over it, and it is made so that what is approved is what was read:
 *
 * - Every line of the request starts with `|`, which only this program writes; the words outside it are always ours.
 * - Nothing is hidden: control characters, bidirectional marks and odd spaces are written as `<U+202E>`, a line that wraps
 *   has no number on its other rows, and every field the agent sent is shown.
 * - A request too long to be read is refused, not shortened (`readRequest`).
 * - "Allow" works only after every row was on the person's screen, which the terminal itself confirms: each drawing of the
 *   view asks the terminal where its cursor is, and only the answer to that question counts what was drawn as shown. A key
 *   pressed before the answer was pressed at an older screen and does nothing.
 *
 * Pure: the app draws the frame, asks the terminal and passes on its answers.
 */
import { isRecord } from "../acp";
import { MAX_SHOWN_CHARS } from "../permission";
import type { Key } from "./keys";
import type { Role, Span } from "./style";
import { span, wrap } from "./style";
import { fit, reveal, widestCells } from "./text";

const KINDS = new Set(["delete", "edit", "execute", "fetch", "move", "other", "read", "search", "switch_mode", "think"]);
const FIELD_NAME = /^[A-Z_][\w-]{0,39}$/iu;
/** Parts of a call that say nothing about what it does. */
const BOOKKEEPING = new Set(["content", "kind", "locations", "rawInput", "status", "title", "toolCallId"]);

/** One line of the request: a word of ours that names what follows, or a line of the agent's under it. */
type SourceLine = { isOurs: true; role: Role; text: string } | { isOurs: false; number: number; text: string };

export interface ReadRequest {
    lines: SourceLine[];
}

/** Collects the lines of a request and counts what had to be spelled out. */
class Collector {
    public hidden = 0;

    public isRightToLeft = false;

    public readonly lines: SourceLine[] = [];

    public length = 0;

    public constructor(private readonly redact: (text: string) => string) {}

    public ours(text: string, role: Role = "strong"): void {
        this.lines.push({ isOurs: true, role, text });
    }

    public theirs(name: string, text: string): void {
        const shown = reveal(this.redact(text));

        this.ours(name);
        this.hidden += shown.hidden;
        this.isRightToLeft ||= shown.isRightToLeft;
        this.length += shown.text.length;

        for (const [index, line] of shown.text.split("\n").entries()) {
            this.lines.push({ isOurs: false, number: index + 1, text: line });
        }
    }

    public value(name: string, value: unknown): void {
        this.theirs(name, typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "undefined"));
    }
}

const readContent = (collector: Collector, item: unknown): void => {
    if (isRecord(item) && item["type"] === "diff" && typeof item["path"] === "string" && typeof item["newText"] === "string") {
        const { newText, oldText, path, ...rest } = item;

        delete rest["type"];

        collector.theirs("Change of the file", path);

        if (typeof oldText === "string") {
            collector.theirs("Text that goes", oldText);
        } else {
            collector.ours("The file is new, or its old text was not given.", "plain");
        }

        collector.theirs("Text that comes", newText);

        if (Object.keys(rest).length > 0) {
            collector.value("More about this change", rest);
        }

        return;
    }

    collector.value("Shown by the agent", item);
};

/**
 * What a request asks, as lines, or why it is refused without asking. The whole call is read: the fields this view has a name
 * for and, as data, all the others.
 */
export const readRequest = (params: Record<string, unknown>, redact: (text: string) => string): ReadRequest | { refusal: string } => {
    const call = isRecord(params["toolCall"]) ? params["toolCall"] : {};
    const tooLong = (length: number): { refusal: string } => {
        return { refusal: `the request is ${String(length)} characters, more than the ${String(MAX_SHOWN_CHARS)} that can be shown whole` };
    };
    // Before anything is laid out: a huge request must not cost the work of showing it.
    const raw = (JSON.stringify(call) ?? "").length;

    if (raw > MAX_SHOWN_CHARS * 4) {
        return tooLong(raw);
    }

    const collector = new Collector(redact);
    const { content, kind, locations, rawInput, title } = call;

    collector.value("What it wants to do", title ?? "(the agent gave no title)");

    if (typeof kind === "string" && KINDS.has(kind)) {
        collector.ours(`Kind of action: ${kind.replace("_", " ")}`);
    } else if (kind !== undefined) {
        collector.value("Kind of action", kind);
    }

    if (Array.isArray(locations) && locations.length > 0) {
        const paths = locations.map((place: unknown) =>
            isRecord(place) && typeof place["path"] === "string" && Object.keys(place).length === 1 ? place["path"] : JSON.stringify(place),
        );

        // One to a field: a line break in a name must not look like a second name.
        for (const path of paths) {
            collector.theirs("File", path);
        }
    } else if (locations !== undefined && !Array.isArray(locations)) {
        collector.value("Files", locations);
    }

    if (isRecord(rawInput) && Object.keys(rawInput).every((name) => FIELD_NAME.test(name))) {
        for (const [name, value] of Object.entries(rawInput)) {
            collector.value(`Field ${name}`, value);
        }
    } else if (rawInput !== undefined && rawInput !== null) {
        collector.value("Input", rawInput);
    }

    if (Array.isArray(content)) {
        for (const item of content as unknown[]) {
            readContent(collector, item);
        }
    } else if (content !== undefined && content !== null) {
        collector.value("Shown by the agent", content);
    }

    const rest = Object.fromEntries(Object.entries(call).filter(([name]) => !BOOKKEEPING.has(name)));

    if (Object.keys(rest).length > 0) {
        collector.value("More about this action", rest);
    }

    if (collector.length > MAX_SHOWN_CHARS) {
        return tooLong(collector.length);
    }

    collector.ours("End of the request.", "dim");

    const warnings: SourceLine[] = [
        ...(collector.hidden > 0
            ? [
                  {
                      isOurs: true as const,
                      role: "bad" as const,
                      text: `Careful: ${String(collector.hidden)} hidden or unusual characters are written as <U+...>.`,
                  },
              ]
            : []),
        ...(collector.isRightToLeft
            ? [
                  {
                      isOurs: true as const,
                      role: "bad" as const,
                      text: "Careful: it has letters written from right to left. Your terminal may show them in another order.",
                  },
              ]
            : []),
    ];

    return { lines: [...warnings, ...collector.lines] };
};

interface Row {
    /** Where this row ends, counted in characters through the whole request: the same place at every width. */
    end: number;
    spans: Span[];
    start: number;
}

/** The narrow margin of the agent's lines: the bar, the number of the line on its first row, a space. */
const GUTTER = 6;
const HEADER_ROWS = 3;
const FOOTER_ROWS = 4;

export const MIN_COLUMNS = 24;
export const MIN_ROWS = HEADER_ROWS + FOOTER_ROWS + 1;

const gutter = (number: number | undefined): Span => span(`|${String(number ?? "").padStart(GUTTER - 2)} `, "accent");

const layout = (lines: ReadonlyArray<SourceLine>, width: number): Row[] => {
    const rows: Row[] = [];
    let place = 0;

    for (const line of lines) {
        const parts = line.isOurs ? wrap([span(line.text, line.role)], width, true) : wrap([span(line.text)], width - GUTTER, false, widestCells);

        for (const [index, part] of parts.entries()) {
            const isFirst = index === 0;
            const start = place;

            // A step for each new line, so an empty one has a place of its own, and the characters of the agent's. Ours wrap by
            // words, which drops spaces, so only their step counts: it is the same at every width.
            place += (isFirst ? 1 : 0) + (line.isOurs ? 0 : part.reduce((sum, { text }) => sum + text.length, 0));
            rows.push({ end: place, spans: line.isOurs ? part : [gutter(isFirst ? line.number : undefined), ...part], start });
        }
    }

    return rows;
};

/**
 * How long a request stands on the screen, and how long the key has to be let go, before a key answers it. A held key repeats
 * faster than this, so the press that answered one request never answers the next; and a multiplexer (which confirms a drawing
 * itself) may be ahead of the person's own screen.
 */
export const SETTLE_MS = 700;

export type PermissionPress = "allow" | "decline" | "ignored" | "moved";

/** A part of the request as places in it (`Row.start` to `Row.end`): what one drawing showed. */
export interface Shown {
    from: number;
    to: number;
}

export class PermissionView {
    /** What is on the screen now has been confirmed by the terminal. */
    private isConfirmed = false;

    private isStale = true;

    /** When the request was first on the screen, or a key was last pressed too early: from then on it settles (`SETTLE_MS`). */
    private restless: number | undefined;

    private rows: Row[] = [];

    /** Everything from the first row up to here was on the person's screen. */
    private seen = 0;

    private size = { columns: 0, rows: 0 };

    private top = 0;

    public constructor(
        private readonly request: ReadRequest,
        /** The folder the agent works in, for the header. */
        private readonly folder: string,
    ) {}

    public canAllow(now: number): boolean {
        return this.isRead && this.isConfirmed && this.isSettled(now);
    }

    /** The whole screen, `rows` rows of it. */
    public frame(columns: number, rows: number, now: number): Span[][] {
        if (columns !== this.size.columns || rows !== this.size.rows) {
            const at = this.rows[this.top]?.start ?? 0;

            this.size = { columns, rows };
            this.rows = layout(this.request.lines, columns);
            this.top = Math.min(
                this.lastTop(),
                Math.max(
                    0,
                    this.rows.findLastIndex((row) => row.start <= at),
                ),
            );
            this.invalidate();
        }

        if (!this.isReadable) {
            const words = "The agent asks for permission. This window is too small to show the request: make it larger, or press Ctrl-N to decline.";
            const shown = wrap([span(words, "warn")], columns, true).slice(0, rows);

            return [...shown, ...Array.from({ length: Math.max(0, rows - shown.length) }, () => [])];
        }

        const window = this.rows.slice(this.top, this.top + this.height);

        return [
            [span("PERMISSION NEEDED", "warn"), span(columns < 50 ? "" : "  nothing runs until you answer")],
            [span("Folder: ", "dim"), span(fit(reveal(this.folder).text.replaceAll("\n", "<U+000A>"), columns - 8))],
            [span("-".repeat(columns), "dim")],
            ...window.map((row) => row.spans),
            ...Array.from({ length: this.height - window.length }, () => []),
            ...this.footer(columns, now),
        ];
    }

    /** What is on the screen can no longer be relied on (another size, a return from the background). */
    public invalidate(): void {
        this.isConfirmed = false;
        this.isStale = true;
    }

    /**
     * After the frame was written: what it shows, when the terminal has to be asked about it (it differs from what was
     * confirmed). The app asks where the cursor is, and hands this back to `confirm` with the answer to that question.
     */
    public takeQuestion(): Shown | undefined {
        if (!this.isStale || !this.isReadable) {
            return undefined;
        }

        this.isStale = false;

        return { from: this.rows[this.top]?.start ?? 0, to: this.rows[Math.min(this.rows.length, this.top + this.height) - 1]?.end ?? 0 };
    }

    /** The terminal has drawn `shown`. It counts as read when it goes on from what was read before; `isLatest`: nothing was drawn since. */
    public confirm(shown: Shown, isLatest: boolean, now: number): void {
        this.restless ??= now;

        if (shown.from <= this.seen) {
            this.seen = Math.max(this.seen, shown.to);
        }

        this.isConfirmed = isLatest && !this.isStale;
    }

    /** `isAlone`: nothing else arrived with the key. An allow that came in a bundle (a paste, keys typed ahead) is not one. */
    public press(key: Key, isAlone: boolean, now: number): PermissionPress {
        if (key.ctrl && (key.name === "n" || key.name === "y")) {
            if (this.isReadable && !this.isSettled(now)) {
                // Still held down from before, or typed ahead: it has to be let go first.
                this.restless &&= now;

                return "ignored";
            }

            // The words for a window that is too small offer to decline too.
            const isAsked = this.isConfirmed || (this.size.columns > 0 && !this.isReadable);

            if (key.name === "n") {
                return isAsked ? "decline" : "ignored";
            }

            return isAlone && this.canAllow(now) ? "allow" : "ignored";
        }

        const page = Math.max(1, this.height - 1);
        const moves: Record<string, number> = { down: 1, end: this.rows.length, home: -this.rows.length, pagedown: page, pageup: -page, up: -1 };
        const move = key.ctrl || key.alt ? undefined : moves[key.name];

        return move === undefined ? "ignored" : this.move(move);
    }

    /** The space bar turns a page, as in a pager; presses that arrive together turn one, since a page that is not drawn is not read. */
    public type(text: string): PermissionPress {
        return text.trim() === "" ? this.move(Math.max(1, this.height - 1)) : "ignored";
    }

    private get height(): number {
        return Math.max(1, this.size.rows - HEADER_ROWS - FOOTER_ROWS);
    }

    private get isRead(): boolean {
        return this.rows.length > 0 && this.seen >= (this.rows.at(-1)?.end ?? Infinity);
    }

    private get isReadable(): boolean {
        return this.size.columns >= MIN_COLUMNS && this.size.rows >= MIN_ROWS;
    }

    private footer(columns: number, now: number): Span[][] {
        const last = Math.min(this.rows.length, this.top + this.height);
        const place = ` rows ${String(this.top + 1)}-${String(last)} of ${String(this.rows.length)} `;
        const rule = [span("--", "dim"), span(place, "strong"), span("-".repeat(Math.max(0, columns - place.length - 2)), "dim")];
        const unread = this.rows.filter((row) => row.end > this.seen).length;
        let allow = "Ctrl-Y  allow this once";

        if (!this.isConfirmed || !this.isSettled(now)) {
            allow = "Waiting for your terminal...";
        } else if (unread > 0) {
            allow = `To allow, read on: Space (${String(unread)} left)`;
        }

        return [
            rule,
            [span(fit(allow, columns), this.canAllow(now) ? "strong" : "plain")],
            [span("Ctrl-N  decline", "strong")],
            [span(fit("Up, Down, PageUp, PageDown move", columns), "dim")],
        ];
    }

    private isSettled(now: number): boolean {
        return this.restless !== undefined && now - this.restless >= SETTLE_MS;
    }

    private lastTop(): number {
        return Math.max(0, this.rows.length - this.height);
    }

    private move(by: number): PermissionPress {
        const top = Math.max(0, Math.min(this.lastTop(), this.top + by));

        // Nothing typed before the view was first on the screen moves it.
        if (top === this.top || this.seen === 0) {
            return "ignored";
        }

        this.top = top;
        this.invalidate();

        return "moved";
    }
}
