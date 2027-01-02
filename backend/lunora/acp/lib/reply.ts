/**
 * The reply a host turn leaves in the thread, built from the chunks the host posted. Pure, so the shape is
 * pinned without a database. Nothing here bills: the agent bills its own account, and host turns write no usage
 * row and charge no credit (`scheduleReplyUsage` is deliberately not called; acp-agent-host.md §5.2). A session that routes through the
 * gateway is metered there against its own token (`acp/gateway-token.ts`); what the computer reports never decides a charge.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import { cutText } from "../../lib/cut-text";
import { logger } from "../../lib/logger";
import { toStorageRef } from "../../lib/storage-ref";
import type { HostChanges } from "./changes";
import { MAX_REPLY_STEER_CHARS, MAX_REPLY_STEERS, type SavedHostSteer } from "./host-steers";
import { HOST_STOP_TEXT, type HostStop } from "./host-stop";
import { savedQuestionsOf, type TurnQuestion } from "./question-record";
import { hostCheckOf } from "./reply-check";
import { savedHelpersOf, type TurnTallies } from "./reply-helpers";
import { hostStepsOf } from "./reply-steps";
import { HOST_MEDIA_IMAGE_MIME_TYPES, HOST_MEDIA_MAX_BYTES, HOST_MEDIA_MAX_INLINE_IMAGE_BYTES, MAX_HOST_REPLY_CHARS, MAX_MEDIA_PER_TURN } from "./constants";

export const HOST_PROVIDER = "acp-host";

/**
 * Marks the text of a host reply for the reader (`packages/chat-ui/src/utils/host-run-text.ts`): it is a coding
 * agent's own text, so its Markdown images are not loaded.
 */
export const HOST_TEXT_MARK = { neore: { runner: "host" } } as const;

const MAX_ERROR_CHARS = 1000;

export type HostReplyReason = "cancelled" | "failed" | "finished" | "interrupted" | "revoked" | "stopped" | "timeout";

/** The turn stopped because the agent's account is out of quota; `resetAt` (epoch ms) only when the agent said. */
export interface HostUsageLimit {
    resetAt?: number;
}

const USAGE_LIMITED = "The agent stopped because its account reached a usage limit.";

/** What one of the agent's own children did, keyed by the tool call that spawned it (§4.7). */
export interface ChildTranscript {
    reasoning: string;
    spawnId: string;
    /** Unset while the child had not ended when the turn did. */
    status?: "cancelled" | "completed" | "failed";
    text: string;
    tools: { id: string; status: string; title: string; toolKind: string }[];
}

/** A file the reply refers to, as its `media` event was stored: attached when the ingest finalized its upload. */
export interface HostMedia {
    contentType?: string;
    fileId?: string;
    name: string;
    /** The Markdown image target the agent wrote, decoded: the reply's text names the file by it. */
    reference?: string;
    size: number;
    storageKey?: string;
}

export interface HostTranscript {
    children: ChildTranscript[];
    /** The turn ran on the person's own model server (`linked_server` events). */
    linkedServer?: true;
    media: HostMedia[];
    reasoning: string;
    /** Where in `text` the person's added words were taken (`steer` events), in the order they came. */
    steers?: SavedHostSteer[];
    /** The turn's tool calls and the agent's own helpers (`reply-check.ts`, `reply-helpers.ts`); absent when the stream was not read whole. */
    tallies?: TurnTallies;
    text: string;
}

/** A reply keeps at most this many children, and each of them this much. The host cuts to the same. */
const MAX_CHILDREN = 16;
const MAX_CHILD_CHARS = 64_000;
const MAX_CHILD_TOOLS = 50;
/**
 * All children together: the reply's own text and reasoning may take 2 x 256 000 characters of the same message row, so
 * the children add at most this much text (half of one of those) and this many tool cards, not 16 times their own caps.
 */
const MAX_CHILDREN_TOTAL_CHARS = 128_000;
const MAX_CHILDREN_TOTAL_TOOLS = 200;

/** A file name as inline code: the name is the agent's text, and must not become Markdown, a link or an image. */
const asCode = (name: string): string => `\`${name.replaceAll(/[`\r\n]/gu, " ").trim()}\``;

export const emptyTranscript = (): HostTranscript => {
    return { children: [], media: [], reasoning: "", tallies: { calls: new Map(), helpers: new Map() }, text: "" };
};

/**
 * What a worker's lead is told the agent returned: its words, or, for a reply of files only, which files, so a
 * file-only result never reads as an empty one. `saved` is whether the reply was saved in the worker's thread: only then
 * are the files "in its thread".
 */
export const hostResultText = (transcript: HostTranscript, saved: boolean): string => {
    if (transcript.text.trim() !== "" || transcript.media.length === 0) {
        return transcript.text;
    }

    const names = transcript.media.map((media) => asCode(media.name)).join(", ");
    const returned = `The agent returned ${transcript.media.length === 1 ? "a file" : `${String(transcript.media.length)} files`} and no text: ${names}.`;

    return saved ? `${returned} They are in its thread.` : `${returned} The reply was not saved.`;
};

/** Changed files a worker's lead is told by name: the rest are counted, and all of them are on the reply in the worker's thread. */
const MAX_NAMED_CHANGES = 20;

/** How many files a turn changed, in one short sentence: no path, so it can ride in a field that is cut. */
export const changesCountText = (changes: HostChanges | undefined): string => {
    if (changes === undefined || changes.files.length === 0) {
        return "";
    }

    return `It changed ${changes.files.length === 1 ? "a file" : `${String(changes.files.length)} files`}.`;
};

/** What a worker's lead is told a turn did to the folder, for a turn whose own words do not say it. */
export const changesText = (changes: HostChanges | undefined): string => {
    if (changes === undefined || changes.files.length === 0) {
        return "";
    }

    const { files } = changes;
    const names = files
        .slice(0, MAX_NAMED_CHANGES)
        .map((file) => asCode(file.path))
        .join(", ");
    const more = files.length > MAX_NAMED_CHANGES ? ` and ${String(files.length - MAX_NAMED_CHANGES)} more` : "";

    return `It changed ${files.length === 1 ? "a file" : `${String(files.length)} files`}: ${names}${more}.`;
};

/** Keeps a stored `media` event for the reply. Past the per-turn count it is dropped, not the turn. */
export const addMediaToTranscript = (transcript: HostTranscript, media: HostMedia): void => {
    if (transcript.media.length < MAX_MEDIA_PER_TURN) {
        transcript.media.push(media);
    }
};

type ChildEvent = Extract<Doc<"persistentChunks">["event"], { spawnId: string }>;

const charsOf = (children: ChildTranscript[]): number => children.reduce((sum, child) => sum + child.text.length + child.reasoning.length, 0);

const toolsOf = (children: ChildTranscript[]): number => children.reduce((sum, child) => sum + child.tools.length, 0);

/**
 * Adds one child event to its child's transcript. The first event for a spawn call makes the child; once it has
 * ended nothing more is added (a repeated end and a late word are ignored), and the completion's own text is kept
 * only for a child that streamed none.
 */
export const appendChildEvent = (transcript: HostTranscript, event: ChildEvent): void => {
    let child = transcript.children.find((candidate) => candidate.spawnId === event.spawnId);

    if (!child) {
        if (transcript.children.length >= MAX_CHILDREN) {
            return;
        }

        child = { reasoning: "", spawnId: event.spawnId, text: "", tools: [] };
        transcript.children.push(child);
    }

    if (child.status !== undefined) {
        return;
    }

    if (event.kind === "child_text") {
        const field = event.field === "text" ? "text" : "reasoning";

        child[field] += event.text.slice(
            0,
            Math.max(0, Math.min(MAX_CHILD_CHARS - child[field].length, MAX_CHILDREN_TOTAL_CHARS - charsOf(transcript.children))),
        );
    } else if (event.kind === "child_tool") {
        const known = child.tools.find((tool) => tool.id === event.id);
        const next = { id: event.id, status: event.status, title: event.title, toolKind: event.toolKind };

        if (known) {
            Object.assign(known, next);
        } else if (child.tools.length < MAX_CHILD_TOOLS && toolsOf(transcript.children) < MAX_CHILDREN_TOTAL_TOOLS) {
            child.tools.push(next);
        }
    } else {
        child.status = event.status;

        if (child.text === "" && event.text !== undefined) {
            child.text = event.text.slice(0, Math.max(0, Math.min(MAX_CHILD_CHARS, MAX_CHILDREN_TOTAL_CHARS - charsOf(transcript.children))));
        }
    }
};

export const isChildEvent = (event: Doc<"persistentChunks">["event"]): event is ChildEvent =>
    event?.kind === "child_text" || event?.kind === "child_tool" || event?.kind === "child_end";

/** What a reply or a live turn shows where the words of a steer are cut or left out: an ellipsis, in no language. */
const MORE = "…";

/** The person's words as a reply keeps them: cut to {@link MAX_REPLY_STEER_CHARS}, with an ellipsis that says so. */
export const savedSteerWords = (words: string): string =>
    words.length > MAX_REPLY_STEER_CHARS ? `${cutText(words, MAX_REPLY_STEER_CHARS - 1)}${MORE}` : words;

/**
 * Adds a place the person's words were taken at, in order. Past {@link MAX_REPLY_STEERS} one last place holds an ellipsis in the words' stead, so the reply says
 * that more were added than it shows; the words of those are in the turn's stored events, never in the reply.
 */
export const addSteerPlace = (steers: SavedHostSteer[], at: number, words: string): void => {
    if (steers.length < MAX_REPLY_STEERS) {
        steers.push({ at, words: savedSteerWords(words) });
    } else if (steers.length === MAX_REPLY_STEERS) {
        steers.push({ at, words: MORE });
    }
};

/** Keeps the place the person's words were taken at, in the text so far. */
export const addSteerToTranscript = (transcript: HostTranscript, words: string): void => {
    transcript.steers ??= [];
    addSteerPlace(transcript.steers, transcript.text.length, words);
};

/** Adds one chunk's text to the transcript, cut at the reply cap; only the part that still fits is joined on. */
export const appendToTranscript = (transcript: HostTranscript, chunk: { reasoning?: string | null; text: string }): void => {
    transcript.text += chunk.text.slice(0, MAX_HOST_REPLY_CHARS - transcript.text.length);
    transcript.reasoning += (chunk.reasoning ?? "").slice(0, MAX_HOST_REPLY_CHARS - transcript.reasoning.length);
};

/** Whether the text is at the cap. A reply with no reasoning never fills that part, so only the text decides when reading can stop. */
export const isTranscriptFull = (transcript: HostTranscript): boolean => transcript.text.length >= MAX_HOST_REPLY_CHARS;

/** `![alt](target "title")`; the desktop reads the same shape (`apps/desktop/src/acp/media.ts`). */
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(\s*(<[^>\n]*>|[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/gu; // eslint-disable-line sonarjs/regex-complexity -- the same shape the desktop parses

const decodedTarget = (target: string): string => {
    const bare = target.startsWith("<") && target.endsWith(">") ? target.slice(1, -1) : target;

    try {
        return decodeURIComponent(bare);
    } catch {
        return bare;
    }
};

/** The text with each image that became an attachment replaced by its alt text: the file is shown below, not as Markdown. */
const withoutAttachedImages = (text: string, references: ReadonlySet<string>): string =>
    references.size === 0
        ? text
        : text.replaceAll(MARKDOWN_IMAGE, (whole, alt: string, target: string) => (references.has(decodedTarget(target)) ? alt : whole));

const formatSize = (bytes: number): string =>
    bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`;

/** Whether an attached file is shown in the message. Any other (a document, or an image over the inline cap) is a download card. */
const isInline = (file: HostMedia): boolean =>
    file.contentType !== undefined && HOST_MEDIA_IMAGE_MIME_TYPES.includes(file.contentType) && file.size <= HOST_MEDIA_MAX_INLINE_IMAGE_BYTES;

/** What the reply says next to a file shown as a download: its name and size. */
const attachedNote = (file: HostMedia): string => `${asCode(file.name)} (${formatSize(file.size)}) is attached as a file.`;

/** What the reply says about a file it could not carry: its name and size, and why. */
const notAttachedNote = (files: HostMedia[]): string =>
    files
        .map((file) =>
            file.size > HOST_MEDIA_MAX_BYTES
                ? `${asCode(file.name)} (${formatSize(file.size)}) is over the ${formatSize(HOST_MEDIA_MAX_BYTES)} limit and was not attached.`
                : `${asCode(file.name)} (${formatSize(file.size)}) could not be attached.`,
        )
        .join("\n\n");

const INTERRUPTED = "The turn was interrupted when the app restarted. Anything the agent started in the background was stopped with it.";

const TIMED_OUT = "The agent stopped sending output, so the turn was ended. The app may have restarted or lost its connection.";

const REVOKED = "This computer was removed, so the turn was ended.";

/** A line about the turn's calls is worth less than the reply: a failure to work one out costs only that line. */
const lineFromCalls = <T>(line: string, work: () => T): T | undefined => {
    try {
        return work();
    } catch (error) {
        logger.warn(`acp: the reply's ${line} was not worked out`, { error: error instanceof Error ? error.message : String(error) });

        return undefined;
    }
};

/**
 * The ends after which the computer's events may not all be here: it restarted and never posts the rest, or the turn was ended from this side (a Stop,
 * the reaper, a removed computer) and what the computer had not posted yet is refused.
 */
const CUT_SHORT: ReadonlySet<HostReplyReason> = new Set(["interrupted", "revoked", "stopped", "timeout"]);

/** The turn did not end well: the host failed, was cut off, went silent or was removed. The reply is always saved. */
const isFailure = (reason: HostReplyReason): boolean => ["failed", "interrupted", "revoked", "timeout"].includes(reason);

const finishReasonOf = (reason: HostReplyReason): "error" | "other" | "stop" => {
    if (isFailure(reason)) {
        return "error";
    }

    return reason === "finished" ? "stop" : "other";
};

/**
 * Whether a turn left nothing the chat counts as an answer: no words, no sub-agent transcript, no file, no changed files and no form question.
 * Thinking, tool cards and a plan are not an answer. One rule for the saved reply and for the lead of a worker.
 */
export const hasNoAnswer = (
    transcript: Pick<HostTranscript, "children" | "media" | "text">,
    changes: HostChanges | undefined,
    questionCount: number,
): boolean =>
    transcript.text.trim() === "" && transcript.children.length === 0 && transcript.media.length === 0 && changes === undefined && questionCount === 0;

/**
 * What the turn was asked with. `command`: one of the agent's own slash commands, which may end without a word. `nothing`: no prompt waits for an answer
 * (the agent began the turn itself), or nobody knows how the turn ended (an imported transcript).
 */
type HostTurnOpener = "command" | "nothing" | "prompt";

/**
 * Why a turn has no whole answer. The one place that decides it, for the saved reply and for the lead of a worker alike.
 *
 * `error` on a turn that finished is the computer's word that it dropped some of the answer: with no text left the answer is `lost`, whatever else the
 * turn left (thinking, changed files, a question) and whatever stop reason came with it, and nobody can say that the agent wrote none.
 */
export const hostStopOf = (end: {
    changes?: HostChanges;
    error?: string;
    opener: HostTurnOpener;
    questionCount: number;
    reason: HostReplyReason;
    /** The stop reason the computer reported. */
    stop?: HostStop;
    transcript: HostTranscript;
}): HostStop | undefined => {
    const { changes, error, opener, questionCount, reason, stop, transcript } = end;

    if (reason === "failed") {
        return stop;
    }

    if (reason !== "finished") {
        return undefined;
    }

    if (transcript.text.trim() !== "" || opener === "nothing") {
        return stop;
    }

    if (error?.trim()) {
        return "lost";
    }

    return stop ?? (opener === "prompt" && hasNoAnswer(transcript, changes, questionCount) ? "empty" : undefined);
};

/**
 * `null` when there is nothing to save: a turn that was stopped, or whose emptiness nobody asked about (`quietIfEmpty`), and wrote nothing. A turn that failed, was
 * interrupted, timed out or lost its device is always saved, so the thread says what happened, and so is one that answered a prompt with
 * nothing (`hostStop`): the prompt never stands there without a reason. A turn that changed files is saved too, even with no words, since the
 * summary lives on the reply.
 */
export const buildHostReply = (input: {
    agentKey: string;
    changes?: HostChanges;
    /** How long the agent had the turn, as its computer timed it; absent where it sent none. */
    durationMs?: number;
    /** Why the turn failed; on a turn that finished, why its output did not arrive whole. */
    error?: string;
    /** The computer's word on whether all the agent's own helpers sent is in the turn; absent where it said nothing. */
    helperEvents?: "lost" | "whole";
    /** Why there is no whole answer ({@link hostStopOf}). */
    hostStop?: HostStop;
    /** The computer dropped events of the turn while the backend was out of reach. */
    missedEvents?: boolean;
    /** The form questions the agent asked this turn (`question-record.ts`): saved on the reply with how each ended. */
    questions?: ReadonlyArray<TurnQuestion>;
    /** An empty turn is not told: one the agent began itself (no prompt waits for it), or one of an imported transcript (nobody knows how it ended). */
    quietIfEmpty?: boolean;
    reason: HostReplyReason;
    transcript: HostTranscript;
    usageLimit?: HostUsageLimit;
}) => {
    const { hostStop } = input;
    // Only a failure can be one: a Stop that raced the limit is a Stop.
    const usageLimit = input.reason === "failed" ? input.usageLimit : undefined;
    const { children, media, reasoning, text } = input.transcript;
    // A turn that only asked a question is saved too: the record lives on the reply. What does not fit is dropped, never the turn.
    const questions = savedQuestionsOf(input.questions ?? []);

    const noAnswer = hasNoAnswer(input.transcript, input.changes, questions.length);
    const wroteNothing = noAnswer && text.length === 0 && reasoning.length === 0;

    // Words the person added to the turn are drawn on the reply, so a turn with them is saved even when the agent wrote nothing.
    const addedWords = (input.transcript.steers ?? []).length > 0;

    if (wroteNothing && !addedWords && !isFailure(input.reason) && (hostStop === undefined || input.quietIfEmpty === true)) {
        return null;
    }

    // A reply with nothing in it but the reason is a failed one, as every reply that only says why there is no answer. One that holds only the person's added words and no reason is not.
    const failed = isFailure(input.reason) || (wroteNothing && hostStop !== undefined) || (noAnswer && hostStop === "lost");

    // The one rule for whatever the reply says about what the turn did (its check, its steps): said only when the stored events are the whole turn. A
    // computer that was out of reach says it dropped some (`dropped`, and `error` on a finished turn whose words were among them).
    const isWholeTurn = input.missedEvents !== true && !CUT_SHORT.has(input.reason) && !(input.reason === "finished" && Boolean(input.error?.trim()));
    const { tallies } = input.transcript;
    const calls = tallies?.calls;
    const hostCheck = isWholeTurn && input.changes !== undefined ? lineFromCalls("check line", () => hostCheckOf(calls)) : undefined;
    const hostSteps = isWholeTurn ? lineFromCalls("step counts", () => hostStepsOf(calls, input.durationMs)) : undefined;
    const hostHelpers = lineFromCalls("helper counts", () => savedHelpersOf({ helperEvents: input.helperEvents, isWholeTurn, tallies }));

    let error: string | undefined;

    switch (input.reason) {
        case "interrupted": {
            error = INTERRUPTED;
            break;
        }
        case "revoked": {
            error = REVOKED;
            break;
        }
        case "timeout": {
            error = TIMED_OUT;
            break;
        }
        default: {
            if (failed || hostStop === "lost") {
                error = cutText(
                    input.error?.trim() || (usageLimit ? USAGE_LIMITED : hostStop && HOST_STOP_TEXT[hostStop]) || "The agent stopped with an error",
                    MAX_ERROR_CHARS,
                );
            }
        }
    }

    const attached = media.filter((file) => file.storageKey !== undefined && file.fileId !== undefined);
    const notAttached = media.filter((file) => file.storageKey === undefined || file.fileId === undefined);
    const notes = [
        ...attached.filter((file) => !isInline(file)).map((file) => attachedNote(file)),
        ...(notAttached.length > 0 ? [notAttachedNote(notAttached)] : []),
    ];
    const references = new Set(attached.flatMap((file) => (file.reference === undefined ? [] : [file.reference])));
    // A place is judged in the text as it is shown: an image that became an attachment is replaced by its alt text, which moves what follows it.
    const hostSteers: SavedHostSteer[] = [];
    let shownText = "";
    let from = 0;

    const steers = input.transcript.steers ?? [];

    for (const steer of steers) {
        const to = Math.min(Math.max(steer.at, from), text.length);

        // Cut at a place that came from the length of the text so far, never at a point inside a character the agent wrote.
        // repo-rule-disable-next-line slice-splits-surrogate-pair -- `to` is a chunk boundary of the agent's own text
        shownText += withoutAttachedImages(text.slice(from, to), references);
        hostSteers.push({ at: shownText.length, words: steer.words });
        from = to;
    }

    shownText += withoutAttachedImages(text.slice(from), references);
    const parts = [
        ...(shownText ? [{ providerMetadata: HOST_TEXT_MARK, text: shownText, type: "text" as const }] : []),
        // The part carries a `storage:` reference, signed when the message is read (`agent/stored-media.ts`).
        // An image over the inline cap goes as an opaque file, so the reader offers it as a download, not a picture.
        ...attached.map((file) => {
            const declared = file.contentType ?? "application/octet-stream";
            const mediaType = HOST_MEDIA_IMAGE_MIME_TYPES.includes(declared) && !isInline(file) ? "application/octet-stream" : declared;

            return { data: toStorageRef(file.storageKey as string), filename: file.name, mediaType, type: "file" as const };
        }),
        ...(notes.length > 0 ? [{ providerMetadata: HOST_TEXT_MARK, text: notes.join("\n\n"), type: "text" as const }] : []),
    ];

    return {
        ...(error !== undefined && { error }),
        ...(attached.length > 0 && { fileIds: [...new Set(attached.map((file) => file.fileId as Id<"chatFiles">))] }),
        finishReason: finishReasonOf(input.reason),
        message: { content: parts, role: "assistant" as const },
        model: input.agentKey,
        provider: HOST_PROVIDER,
        // The children's transcripts ride beside the reply, keyed by the call that spawned each. The reply has no tool
        // parts to hang them on (a host turn keeps text and reasoning only), and a content part type of their own would
        // touch every reader of message content.
        providerMetadata: {
            neore: {
                billed: false,
                runtime: HOST_PROVIDER,
                ...(children.length > 0 && { subagentTranscripts: children }),
                ...(input.changes !== undefined && { hostChanges: input.changes }),
                ...(hostCheck !== undefined && { hostCheck }),
                ...(hostSteps !== undefined && { hostSteps }),
                ...(hostHelpers !== undefined && { hostHelpers }),
                ...(hostStop !== undefined && { hostStop }),
                ...(questions.length > 0 && { hostQuestions: questions }),
                ...(hostSteers.length > 0 && { hostSteers }),
                ...(input.transcript.linkedServer && { linkedServer: true }),
                ...(usageLimit !== undefined && { usageLimit: { ...(usageLimit.resetAt !== undefined && { resetAt: usageLimit.resetAt }) } }),
            },
        },
        ...(reasoning && { reasoning }),
        status: failed ? ("failed" as const) : ("success" as const),
    };
};
