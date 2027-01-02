/**
 * What a handoff is built from: the thread's active path read upward from the leaf, a page at a time, as
 * turns. Bounded on purpose — a switch on a 5,000-row thread reads what the tail and the summary can use, not
 * the thread (harness-switch.md, S2).
 */
import { CHARACTERS_PER_TOKEN, estimateTokensFromCharacters } from "@neore/ai/models";
import type { ModelMessage } from "ai";

import { readHostSteers, splitAtSteers } from "../acp/lib/host-steers";
import { isUnreceivedOriginPrompt } from "../acp/lib/unreceived-prompt";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { agentKeyOf, agentSwitchOf } from "./agent-switch-logic";
import type { AgentSwitchPart } from "./agent-switch-validators";
import { isKeyPrompt, isStrangersPrompt } from "../chat/lib/attached-text";
import { FILE_TOKEN_ESTIMATE_CHARS, IMAGE_TOKEN_ESTIMATE_CHARS } from "../chat/lib/auto-continue";
import { type ByteMeter, walkPath } from "./branch-rows";
import { isContextResetRow } from "./context-reset-shape";
import { HANDOFF_BUDGET_TOKENS, HANDOFF_SUMMARY_INPUT_TOKENS, type HandoffTurn } from "./handoff";
import { extractText } from "./shared";

type Row = Doc<"messages">;
type Reader = Pick<QueryCtx, "db">;

/** Rows read per step of a path walk. */
const PAGE_ROWS = 100;

/**
 * Pages a search for an earlier divider reads before giving up: 3,000 rows. It is also the most pages of path a reply's history read walks
 * (`fetchRecentAndSearchMessages`); other walks use the same bound.
 */
export const MAX_SEARCH_PAGES = 30;

/**
 * A turn is kept this long at most. Nothing past the budget can be shown verbatim anyway, and the one extra
 * character keeps a turn that is too long for the handoff looking too long to `planHandoff`.
 */
const MAX_TURN_CHARACTERS = HANDOFF_BUDGET_TOKENS * CHARACTERS_PER_TOKEN + 1;

/** The user or assistant text of a row, or `null` for a divider, a tool row and a row with no text. */
export const turnOfRow = (row: Pick<Row, "message" | "providerMetadata">): HandoffTurn | null => {
    if (agentSwitchOf(row)) {
        return null;
    }

    const message = row.message as ModelMessage | undefined;

    if (message?.role !== "user" && message?.role !== "assistant") {
        return null;
    }

    const text = extractText(message)?.trim();

    return text ? { role: message.role, text: text.slice(0, MAX_TURN_CHARACTERS) } : null;
};

/** What the person added to a coding agent's turn is handed on as their own words: said while the agent worked, and never merged into what the agent wrote. */
const ADDED_WHILE_WORKING = "[Added while the agent was working] ";

/**
 * The turns of a row, oldest first: one, or, for a coding agent's reply the person added words to (`providerMetadata.neore.hostSteers`), the agent's text up to each
 * place, the person's words there as a turn of theirs, and the agent's text after it. The words are not in the reply's text, so a handoff that read only the text
 * would lose them.
 */
export const turnsOfRow = (row: Pick<Row, "message" | "providerMetadata">): HandoffTurn[] => {
    const turn = turnOfRow(row);
    const message = row.message as ModelMessage | undefined;
    const steers = message?.role === "assistant" && !agentSwitchOf(row) ? readHostSteers(row.providerMetadata) : undefined;

    if (steers === undefined) {
        return turn === null ? [] : [turn];
    }

    const pieces = splitAtSteers(extractText(message as ModelMessage) ?? "", steers).flatMap((piece): HandoffTurn[] => {
        const text = (piece.kind === "steer" ? piece.words : piece.text).trim();

        if (text === "") {
            return [];
        }

        return piece.kind === "steer"
            ? [{ role: "user", text: `${ADDED_WHILE_WORKING}${text}`.slice(0, MAX_TURN_CHARACTERS) }]
            : [{ role: "assistant", text: text.slice(0, MAX_TURN_CHARACTERS) }];
    });

    if (pieces.length > 0) {
        return pieces;
    }

    return turn === null ? [] : [turn];
};

/** `turns` (newest first) with neighbours of one role joined: an assistant reply saved in steps reads as one turn. */
const joinSameRole = (turns: HandoffTurn[]): HandoffTurn[] => {
    const joined: HandoffTurn[] = [];

    for (const turn of turns) {
        const last = joined.at(-1);

        if (last?.role === turn.role) {
            joined[joined.length - 1] = { role: turn.role, text: `${turn.text}\n\n${last.text}`.slice(0, MAX_TURN_CHARACTERS) };
        } else {
            joined.push(turn);
        }
    }

    return joined;
};

export interface HandoffSource {
    /** Who wrote the rows the turns came from: a computer is never handed text someone else wrote. */
    authorIds: string[];
    /** One of the turns is a prompt an API key sent: Codex is not handed such a conversation (`acp/lib/codex-keys.ts`). */
    keyPrompted: boolean;
    /** Rows older than the ones read exist, so the summary does not cover the whole thread. */
    omittedEarlier: boolean;
    /** The handoff of the divider a thread that took over from another begins with, when the walk read up to it: the conversation of before, in no turn of its own. */
    opening?: string;
    /**
     * The turns, or a handoff among them, hold what an API key wrote (`isStrangersPrompt`), so the session that takes them over is marked as one a key wrote to
     * (`acpSessions.originPrompted`).
     */
    originPrompted: boolean;
    /** The walk ended at a context reset (`/clear`), so nothing from before it is part of the conversation. */
    reachedReset: boolean;
    /** A user or assistant message (text or not) sits on the rows read, after the newest context reset. */
    sawMessage: boolean;
    /** Newest first. */
    turns: HandoffTurn[];
}

/**
 * The turns from the path ending at `leaf` upward, newest first, until `stopAtId` (exclusive), the top of the
 * path, or as much as the tail and the summary's input can use. The text limit does not bound a path of rows with no text (images,
 * files), so the walk also stops after `maxPages` pages of rows ({@link MAX_SEARCH_PAGES} unless a caller sets fewer) and says it left earlier ones out.
 * Rows weigh up to 2 MB, so a page count does not bound the bytes: a `meter` does. Its pages end when the stored bytes read pass its limit,
 * the next page starts at the row that ended the last (none skipped), and once it is spent the walk stops and says it left earlier rows out.
 * `successOnly` leaves out the text of a row that did not finish; the row still counts as a message seen. What an API key sent and no agent ever took is no
 * part of the conversation (`isUnreceivedOriginPrompt`).
 */
export const collectHandoffSource = async (
    context: Reader,
    threadId: Id<"threads">,
    leaf: Row,
    options: { maxPages?: number; meter?: ByteMeter; stopAtId?: string; successOnly?: boolean } = {},
): Promise<HandoffSource> => {
    const limit = (HANDOFF_BUDGET_TOKENS + HANDOFF_SUMMARY_INPUT_TOKENS) * CHARACTERS_PER_TOKEN;
    const turns: HandoffTurn[] = [];
    const authorIds = new Set<string>();
    let characters = 0;
    let cursor: Row | null = leaf;
    let cutShort = false;
    // The newest context reset (`/clear`) on the path ends what is handed over, whatever `stopAtId` says: nothing the
    // person cleared reaches another agent or a computer. Stopping there is not leaving turns out.
    let reachedReset = false;
    let originPrompted = false;
    let keyPrompted = false;
    let opening: string | undefined;
    let pages = 0;
    let sawMessage = false;
    const { meter } = options;

    while (
        cursor &&
        cursor._id !== options.stopAtId &&
        characters < limit &&
        !reachedReset &&
        pages < (options.maxPages ?? MAX_SEARCH_PAGES) &&
        (meter === undefined || meter.used < meter.limit)
    ) {
        pages += 1;

        const { next, rows } = await walkPath(context, threadId, cursor, { limit: PAGE_ROWS, meter, stopAtId: options.stopAtId });

        for (const [index, row] of rows.entries()) {
            if (isContextResetRow(row)) {
                reachedReset = true;
                break;
            }

            const divider = agentSwitchOf(row);

            // The first row of a thread that took over names itself as the row it follows, between a model and a coding agent. A move or a switch in a chat
            // with no message yet names itself too, but hands nothing over.
            if (divider?.startMessageId === row._id && divider.from.kind !== divider.to.kind) {
                opening = divider.handoff;
            }

            originPrompted ||= divider?.originPrompted === true;

            if (isUnreceivedOriginPrompt(row)) {
                continue;
            }

            originPrompted ||= isStrangersPrompt(row.message as Parameters<typeof isStrangersPrompt>[0]);
            keyPrompted ||= isKeyPrompt(row.message as Parameters<typeof isKeyPrompt>[0]);

            const role = (row.message as { role?: string } | undefined)?.role;

            sawMessage ||= role === "user" || role === "assistant";

            const rowTurns = options.successOnly === true && row.status !== "success" ? [] : turnsOfRow(row);

            // Newest first: a row's own turns come in reverse.
            for (const turn of rowTurns.toReversed()) {
                turns.push(turn);
                characters += turn.text.length;
            }

            if (rowTurns.length > 0 && typeof row.userId === "string") {
                authorIds.add(row.userId);
            }

            // The limit is checked per row, not per page, so one page of large messages cannot overshoot it.
            if (characters >= limit) {
                cutShort = index < rows.length - 1;
                break;
            }
        }

        cursor = reachedReset ? null : next;
    }

    // The walk stops AT `stopAtId`, leaving it as `cursor`: not a row that was left unread.
    return {
        authorIds: [...authorIds],
        keyPrompted,
        omittedEarlier: !reachedReset && (cutShort || (cursor !== null && cursor._id !== options.stopAtId)),
        originPrompted,
        reachedReset,
        ...(opening && { opening }),
        sawMessage,
        turns: joinSameRole(turns),
    };
};

/** A media part's fixed estimate: it has no text, but the model is sent it. Text is not counted here: `row.text` has it. */
const mediaPartCharacters = (part: { type?: unknown } | null): number => {
    if (typeof part?.type === "string" && part.type.startsWith("image")) {
        return IMAGE_TOKEN_ESTIMATE_CHARS;
    }

    if (typeof part?.type === "string" && part.type.startsWith("file")) {
        return FILE_TOKEN_ESTIMATE_CHARS;
    }

    return 0;
};

/** What a tool result sends the model: its value as JSON, or for a content output, its text and each media part. */
const toolOutputCharacters = (output: { type?: unknown; value?: unknown } | null | undefined): number => {
    if (output?.type === "content" && Array.isArray(output.value)) {
        return (output.value as ReadonlyArray<{ text?: unknown; type?: unknown } | null>).reduce(
            (sum, part) => sum + (part?.type === "text" && typeof part.text === "string" ? part.text.length : mediaPartCharacters(part)),
            0,
        );
    }

    return JSON.stringify(output?.value ?? null).length;
};

/** The characters the model is sent for a row's parts that carry no stored text: media, and what tool calls returned. */
const mediaCharacters = (row: Pick<Row, "message">): number => {
    const content = (row.message as { content?: unknown } | undefined)?.content;

    if (!Array.isArray(content)) {
        return 0;
    }

    let characters = 0;

    for (const part of content as ReadonlyArray<{ output?: unknown; type?: unknown } | null>) {
        characters +=
            part?.type === "tool-result"
                ? toolOutputCharacters(part.output as { type?: unknown; value?: unknown } | null)
                : mediaPartCharacters(part as { type?: unknown } | null);
    }

    return characters;
};

/** The characters of a row the model is sent: its stored text plus a fixed estimate for each image or file part. */
export const rowCharacters = (row: Pick<Row, "message" | "text">): number => (row.text?.length ?? 0) + mediaCharacters(row);

/**
 * Estimated tokens of the path ending at `from` (inclusive), counting up toward `cap` and stopping the walk once
 * past it: the stored text of each row plus a fixed estimate for each image or file part, which have no text.
 * `stopAtId` ends the count at that row (exclusive). `maxPages` bounds the read: a path longer than that many pages
 * counts as past the cap whatever its rows say. `maxRows` counts only that many rows from `from`. `successOnly` counts
 * only rows that finished (`success`), and `maxRows` counts those: what the model is sent is read the same way.
 */
export const pathTokens = async (
    context: Reader,
    threadId: Id<"threads">,
    from: Row | null,
    options: { cap: number; maxPages?: number; maxRows?: number; maxWalkPages?: number; stopAtId?: string; successOnly?: boolean },
): Promise<number> => {
    let characters = 0;
    let cursor = from;
    let pages = 0;
    let rowsLeft = options.maxRows ?? Infinity;

    while (cursor && cursor._id !== options.stopAtId) {
        pages += 1;

        // Failed rows do not count toward `maxRows`, so this bounds the walk itself: what was counted so far is returned.
        if (options.maxWalkPages !== undefined && pages > options.maxWalkPages) {
            break;
        }

        if (options.maxPages !== undefined && pages > options.maxPages) {
            return options.cap + 1;
        }

        const { next, rows } = await walkPath(context, threadId, cursor, { limit: Math.min(PAGE_ROWS, rowsLeft), stopAtId: options.stopAtId });

        let counted = 0;

        for (const row of rows) {
            if (options.successOnly && row.status !== "success") {
                continue;
            }

            characters += rowCharacters(row);
            counted += 1;
        }

        rowsLeft -= options.successOnly ? counted : rows.length;

        if (rowsLeft <= 0 || estimateTokensFromCharacters(characters) > options.cap) {
            break;
        }

        cursor = next;
    }

    return estimateTokensFromCharacters(characters);
};

/**
 * The rows a reply on the path ending at `from` reads as history, oldest first: the newest `limit` of the
 * successful ones, as the reply loader takes them (`agent/client/search.ts`). A failed or pending row is skipped
 * and does not use up the window; a divider is a successful row like any other. Gives up after
 * {@link MAX_SEARCH_PAGES} pages of rows. With `stopAtId` the window ends below that row (a compaction's cover).
 */
export const replyWindowRows = async (context: Reader, threadId: Id<"threads">, from: Row | null, limit: number, stopAtId?: string): Promise<Row[]> => {
    const window: Row[] = [];
    let cursor = from;

    for (let page = 0; cursor && cursor._id !== stopAtId && window.length < limit && page < MAX_SEARCH_PAGES; page += 1) {
        const { next, rows } = await walkPath(context, threadId, cursor, { limit: PAGE_ROWS, ...(stopAtId && { stopAtId }) });

        for (const row of rows) {
            if (row.status === "success" && window.length < limit) {
                window.push(row);
            }
        }

        cursor = next;
    }

    return window.toReversed();
};

/** Rows from `from` (inclusive) up to `stopAtId` (exclusive), counted up to `cap`. */
export const rowsSince = async (context: Reader, threadId: Id<"threads">, from: Row, stopAtId: string, cap: number): Promise<number> => {
    let count = 0;
    let cursor: Row | null = from;

    while (cursor && cursor._id !== stopAtId && count < cap) {
        const { next, rows } = await walkPath(context, threadId, cursor, { limit: PAGE_ROWS, stopAtId });

        count += rows.length;
        cursor = next;
    }

    return count;
};

/** A divider with the row that holds it. */
export interface DividerRow {
    part: AgentSwitchPart;
    row: Row;
}

/** The outcome of a divider search: the divider, or whether the search read the whole path (`exhausted: false`) or gave up at its bound. */
export type DividerSearch = { divider: DividerRow; exhausted: false } | { divider?: undefined; exhausted: boolean };

/**
 * The newest divider on the path ending at `from` (inclusive) that satisfies `accept`, a page at a time.
 * Gives up after {@link MAX_SEARCH_PAGES} pages, and says so: no divider after a complete search is not no divider
 * within the bound.
 */
const searchDivider = async (
    context: Reader,
    threadId: Id<"threads">,
    from: Row | null,
    accept: (part: AgentSwitchPart) => boolean,
): Promise<DividerSearch> => {
    let cursor = from;

    for (let page = 0; cursor && page < MAX_SEARCH_PAGES; page += 1) {
        const { next, rows } = await walkPath(context, threadId, cursor, { limit: PAGE_ROWS });

        for (const row of rows) {
            const part = agentSwitchOf(row);

            if (part && accept(part)) {
                return { divider: { part, row }, exhausted: false };
            }
        }

        cursor = next;
    }

    return { exhausted: cursor !== null };
};

const findDivider = async (
    context: Reader,
    threadId: Id<"threads">,
    from: Row | null,
    accept: (part: AgentSwitchPart) => boolean,
): Promise<DividerRow | undefined> => {
    const { divider } = await searchDivider(context, threadId, from, accept);

    return divider;
};

/** The newest divider on the path ending at `from` that moved on FROM `model`: the agent had seen the thread through its `startMessageId`. */
export const findDividerLeaving = async (context: Reader, threadId: Id<"threads">, from: Row | null, model: string): Promise<DividerRow | undefined> =>
    await findDivider(context, threadId, from, (part) => agentKeyOf(part.from) === model);

/** The newest divider on the path ending at `from` that moved on TO `model`: where the agent came into the thread. */
export const findDividerEntering = async (context: Reader, threadId: Id<"threads">, from: Row | null, model: string): Promise<DividerSearch> =>
    await searchDivider(context, threadId, from, (part) => agentKeyOf(part.to) === model);

/** The newest divider on the path ending at `from` that carries a handoff: what stands in for the thread up to it. */
export const findPathHandoff = async (context: Reader, threadId: Id<"threads">, from: Row | null): Promise<DividerRow | undefined> =>
    await findDivider(context, threadId, from, (part) => Boolean(part.handoff) && (part.mode === "portable" || part.mode === "delta"));
