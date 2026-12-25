/**
 * One session as the screen shows it: a list of blocks built from the agent's updates and from what the person did. It holds
 * the words as they came; cleaning and redaction happen where they are drawn (`transcript-view.ts`). Everything the agent
 * sends is checked by shape, bounded, and dropped when it does not fit.
 */
import { isRecord } from "../acp";
import { label } from "./text";

/** The most text one block keeps, in UTF-16 units; the rest is left out and said so. */
export const MAX_BLOCK_TEXT = 200_000;
/** The most blocks one session keeps, and the most text in all of them; the oldest go. */
export const MAX_BLOCKS = 3000;
export const MAX_SESSION_TEXT = 10_000_000;
/** The most text a tool's output, and each side of a change it makes, keeps. */
const MAX_TOOL_TEXT = 50_000;
const MAX_CHANGES = 10;
const MAX_TITLE = 4000;
const MAX_ENTRY = 500;
const HIGH_SURROGATE_AT_END = /[\u{D800}-\u{DBFF}]$/u;
const TRIMMED = "Earlier parts of this session are not kept on the screen.";
const MAX_PLAN = 50;
const MAX_CHOICES = 200;
const MAX_ID = 512;

export type ToolStatus = "done" | "failed" | "running" | "waiting";

export interface FileChange {
    newText: string;
    oldText: string;
    path: string;
}

export interface PlanEntry {
    status: "done" | "now" | "todo";
    text: string;
}

export type BlockBody =
    | { kind: "answer" | "log" | "person" | "thought"; text: string }
    | { entries: PlanEntry[]; kind: "plan" }
    /** A line of this program's own. It never holds a word of the agent's. */
    | { isBad: boolean; kind: "note"; text: string }
    | { callId: string; changes: FileChange[]; kind: "tool"; output: string; status: ToolStatus; title: string };

export type Block = BlockBody & {
    readonly id: number;
    /** It goes on with the text of the block before it, which was full. */
    isContinued: boolean;
    /** Text is still being added. */
    isOpen: boolean;
    /** Counts the changes, so a drawn block is drawn again only when it changed. */
    version: number;
};

export interface Choice {
    name: string;
    value: string;
}

export interface Setting {
    category: string;
    choices: Choice[];
    current: string;
    id: string;
    name: string;
}

export interface Usage {
    cost?: number;
    size: number;
    used: number;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const records = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((entry: unknown) => isRecord(entry)) : []);
const bounded = (value: string, limit = MAX_BLOCK_TEXT): string =>
    value.length > limit ? `${value.slice(0, limit)}\n[cut here: ${String(value.length - limit)} more characters]` : value;

const STATUSES: Record<string, ToolStatus> = { completed: "done", failed: "failed", in_progress: "running", pending: "waiting" };
const PLAN_STATUSES: Record<string, PlanEntry["status"]> = { completed: "done", in_progress: "now", pending: "todo" };

const planOf = (value: unknown): PlanEntry[] => {
    const entries = records(value).flatMap((entry) => {
        const status = PLAN_STATUSES[text(entry["status"])];

        return status !== undefined && text(entry["content"]).trim() !== "" ? [{ status, text: bounded(text(entry["content"]), MAX_ENTRY) }] : [];
    });

    return entries.length > MAX_PLAN
        ? [...entries.slice(0, MAX_PLAN), { status: "todo", text: `[cut here: ${String(entries.length - MAX_PLAN)} more entries]` }]
        : entries;
};

/** The choices of one setting; a group of choices is taken as its members. */
const choicesOf = (value: unknown): Choice[] =>
    records(value)
        .flatMap((entry) => (Array.isArray(entry["options"]) ? records(entry["options"]) : [entry]))
        .flatMap((entry) => {
            const id = text(entry["value"]) || text(entry["id"]);

            return id === "" || id.length > MAX_ID ? [] : [{ name: text(entry["name"]) || id, value: id }];
        })
        .slice(0, MAX_CHOICES);

/** The settings an answer or an update carries, or `undefined` when it carries none. The older `modes` stand in when there is no list. */
export const settingsOf = (body: Record<string, unknown>): Setting[] | undefined => {
    if (Array.isArray(body["configOptions"])) {
        return records(body["configOptions"])
            .slice(0, 20)
            .flatMap((option) => {
                const id = text(option["id"]);
                const choices = choicesOf(option["options"]);

                return id === "" || id.length > MAX_ID || choices.length === 0
                    ? []
                    : [
                          {
                              category: text(option["category"]).toLowerCase(),
                              choices,
                              current: text(option["currentValue"]),
                              id,
                              name: text(option["name"]) || id,
                          },
                      ];
            });
    }

    const { modes } = body;

    if (isRecord(modes) && Array.isArray(modes["availableModes"])) {
        const choices = choicesOf(modes["availableModes"]);

        return choices.length === 0 ? undefined : [{ category: "mode", choices, current: text(modes["currentModeId"]), id: "", name: "Mode" }];
    }

    return undefined;
};

/** What an edit changes, from a call's own content or from the arguments of an edit tool. */
const changesOf = (update: Record<string, unknown>): FileChange[] => {
    const shown = records(update["content"])
        .filter((item) => item["type"] === "diff" && typeof item["newText"] === "string")
        .map((item) => {
            return { newText: bounded(text(item["newText"]), MAX_TOOL_TEXT), oldText: bounded(text(item["oldText"]), MAX_TOOL_TEXT), path: text(item["path"]) };
        });

    if (shown.length > MAX_CHANGES) {
        return [...shown.slice(0, MAX_CHANGES), { newText: `[cut here: ${String(shown.length - MAX_CHANGES)} more changes]`, oldText: "", path: "" }];
    }

    if (shown.length > 0) {
        return shown;
    }

    const input = update["rawInput"];

    return isRecord(input) && typeof input["old_string"] === "string" && typeof input["new_string"] === "string"
        ? [{ newText: bounded(input["new_string"], MAX_TOOL_TEXT), oldText: bounded(input["old_string"], MAX_TOOL_TEXT), path: text(input["path"]) }]
        : [];
};

/** How much text a block holds. */
const sizeOf = (body: BlockBody): number => {
    if (body.kind === "tool") {
        return body.changes.reduce(
            (sum, change) => sum + change.newText.length + change.oldText.length + change.path.length,
            body.output.length + body.title.length,
        );
    }

    return body.kind === "plan" ? body.entries.reduce((sum, entry) => sum + entry.text.length, 0) : body.text.length;
};

/** The text of one part of an output. A change is shown by itself; any other part is named, so nothing is missing without a word. */
const partOf = (item: Record<string, unknown>): string[] => {
    if (item["type"] === "content" && isRecord(item["content"]) && typeof item["content"]["text"] === "string") {
        return [item["content"]["text"]];
    }

    return item["type"] === "diff" && typeof item["newText"] === "string" ? [] : [`[a part that is not shown here: ${label(JSON.stringify(item), 200)}]`];
};

const outputOf = (content: unknown): string =>
    records(content)
        .flatMap((item) => partOf(item))
        .join("\n");

export class Conversation {
    public readonly blocks: Block[] = [];

    /** The agent is repeating a saved session: only then are the person's words taken from it. */
    public isReplaying = false;

    public settings: Setting[] = [];

    public usage: Usage | undefined;

    private nextId = 1;

    /** How much text the blocks hold. */
    private size = 0;

    private readonly tools = new Map<string, number>();

    public constructor(public sessionId: string) {}

    /** The agent has opened the session this shows. */
    public open(sessionId: string, settings: Setting[]): void {
        this.sessionId = sessionId;
        this.settings = settings;
    }

    public note(line: string, isBad = false): void {
        this.add({ isBad, kind: "note", text: line });
    }

    public person(line: string): void {
        this.add({ kind: "person", text: line });
    }

    /** The agent's own diagnostics, or an error it answered with: its words, never shown as ours. */
    public log(line: string): void {
        const last = this.blocks.at(-1);

        if (line === "" || !last?.isOpen || last.kind === "log") {
            this.stream("log", line);

            return;
        }

        // In the middle of an answer: it stands before the answer, which stays whole, in one block however many pieces it comes in.
        const before = this.blocks.at(-2);

        if (before?.kind === "log" && before.isOpen && before.text.length + line.length <= MAX_BLOCK_TEXT) {
            before.text += line;
            before.version += 1;
            this.size += line.length;

            return;
        }

        const isAnswerOpen = last.isOpen;

        this.blocks.pop();
        this.add({ kind: "log", text: bounded(line) }, true);
        this.blocks.push(last);
        last.isOpen = isAnswerOpen;
    }

    public setting(category: string): Setting | undefined {
        return this.settings.find((setting) => setting.category === category);
    }

    /** The last answer the agent gave, as it came: all of it, also when it was too long for one block. */
    public get lastAnswer(): string | undefined {
        const isAnswer = (block: Block | undefined): block is Block & { kind: "answer"; text: string } => block?.kind === "answer";
        const end = this.blocks.findLastIndex((block) => isAnswer(block) && block.text.trim() !== "");
        let start = end;

        while (start > 0 && this.blocks[start]?.isContinued) {
            start -= 1;
        }

        const parts = end === -1 ? [] : this.blocks.slice(start, end + 1).filter((block) => isAnswer(block));

        return parts.length === 0 ? undefined : parts.map((block) => block.text).join("");
    }

    /** The turn is over: nothing is still being written, and a call without an end has none. */
    public endTurn(): void {
        this.closeText();

        for (const block of this.blocks) {
            if (!(block.kind === "tool" && (block.status === "running" || block.status === "waiting"))) {
                continue;
            }

            block.status = "failed";
            block.version += 1;
        }
    }

    /** A `session/update` of this session. */
    public update(update: Record<string, unknown>): void {
        const { content } = update;
        const words = isRecord(content) ? text(content["text"]) : "";

        switch (update["sessionUpdate"]) {
            case "agent_message_chunk": {
                this.stream("answer", words);
                break;
            }
            case "agent_thought_chunk": {
                this.stream("thought", words);
                break;
            }
            case "config_option_update": {
                this.settings = settingsOf(update) ?? this.settings;
                break;
            }
            case "current_mode_update": {
                const mode = this.setting("mode");
                const current = text(update["currentModeId"]);

                if (mode?.choices.some((choice) => choice.value === current)) {
                    mode.current = current;
                }

                break;
            }
            case "plan": {
                this.plan(planOf(update["entries"]));
                break;
            }
            case "tool_call": {
                this.toolCall(update);
                break;
            }
            case "tool_call_update": {
                this.toolUpdate(update);
                break;
            }
            case "usage_update": {
                this.readUsage(update);
                break;
            }
            case "user_message_chunk": {
                if (words !== "" && this.isReplaying) {
                    this.person(words);
                }

                break;
            }
            default: {
                break;
            }
        }
    }

    private add(body: BlockBody, isOpen = false, isContinued = false): Block {
        this.closeText();

        const block: Block = { ...body, id: this.nextId, isContinued, isOpen, version: 0 };

        this.nextId += 1;
        this.blocks.push(block);

        this.size += sizeOf(block);
        this.trim();

        return block;
    }

    /** Lets go of the oldest blocks past the limits, never of the last one, and says so where they were. */
    private trim(): void {
        const isFull = (): boolean => this.blocks.length > 1 && (this.blocks.length > MAX_BLOCKS || this.size > MAX_SESSION_TEXT);

        if (!isFull()) {
            return;
        }

        while (isFull()) {
            const gone = this.blocks.shift();

            if (gone) {
                this.size -= sizeOf(gone);
            }

            if (gone?.kind === "tool" && this.tools.get(gone.callId) === gone.id) {
                this.tools.delete(gone.callId);
            }
        }

        this.size += TRIMMED.length;
        this.blocks.unshift({ id: 0, isBad: false, isContinued: false, isOpen: false, kind: "note", text: TRIMMED, version: 0 });
    }

    /** The last block, and a log that came in the middle of it, are being written no more. */
    private closeText(): void {
        const written = this.blocks.slice(-2).filter((block) => block.isOpen);

        for (const block of written) {
            block.isOpen = false;
            block.version += 1;
        }
    }

    /** Adds text to the block that is being written. A full one is followed by another, so each stays cheap to draw and nothing is left out. */
    private stream(kind: "answer" | "log" | "thought", piece: string): void {
        let rest = piece;

        while (rest !== "") {
            const last = this.blocks.at(-1);
            const open = last?.isOpen && last.kind === kind ? last : undefined;
            const room = MAX_BLOCK_TEXT - (open?.text.length ?? 0);
            // Not between the two halves of one character.
            const end = rest.length > room && HIGH_SURROGATE_AT_END.test(rest.slice(0, room)) ? room - 1 : room;
            const taken = rest.slice(0, end);

            if (open && taken !== "") {
                open.text += taken;
                open.version += 1;
                this.size += taken.length;
                this.trim();
            } else {
                this.add({ kind, text: open ? rest.slice(0, MAX_BLOCK_TEXT) : taken }, true, open !== undefined);
            }

            rest = rest.slice(open && taken === "" ? MAX_BLOCK_TEXT : taken.length);
        }
    }

    private plan(entries: PlanEntry[]): void {
        const last = this.blocks.findLast((block) => block.kind === "plan" || block.kind === "person");

        // One list per turn, which each update replaces where it stands.
        if (last?.kind === "plan") {
            last.entries = entries;
            last.version += 1;
        } else if (entries.length > 0) {
            this.add({ entries, kind: "plan" });
        }
    }

    private toolCall(update: Record<string, unknown>): void {
        const callId = text(update["toolCallId"]).slice(0, MAX_ID);
        const block = this.add({
            callId,
            changes: changesOf(update),
            kind: "tool",
            output: bounded(outputOf(update["content"]), MAX_TOOL_TEXT),
            status: STATUSES[text(update["status"])] ?? "waiting",
            title: bounded(text(update["title"]), MAX_TITLE) || "a tool",
        });

        // Ids repeat between replies: an update means the last call that had it.
        this.tools.set(callId, block.id);
    }

    private toolUpdate(update: Record<string, unknown>): void {
        const id = this.tools.get(text(update["toolCallId"]).slice(0, MAX_ID));
        const block = this.blocks.findLast((candidate) => candidate.id === id);

        if (block?.kind !== "tool") {
            return;
        }

        const changes = changesOf(update);
        const output = outputOf(update["content"]);
        const before = sizeOf(block);

        block.status = STATUSES[text(update["status"])] ?? block.status;
        block.title = bounded(text(update["title"]), MAX_TITLE) || block.title;
        block.changes = changes.length > 0 ? changes : block.changes;
        block.output = output === "" ? block.output : bounded(output, MAX_TOOL_TEXT);
        block.version += 1;
        this.size += sizeOf(block) - before;
        this.trim();
    }

    private readUsage(update: Record<string, unknown>): void {
        const { cost, size, used } = update;

        if (typeof used === "number" && typeof size === "number" && used >= 0 && size > 0 && Number.isFinite(used) && Number.isFinite(size)) {
            const amount = isRecord(cost) && cost["currency"] === "USD" ? cost["amount"] : undefined;

            this.usage = { size, used, ...(typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && { cost: amount }) };
        }
    }
}
