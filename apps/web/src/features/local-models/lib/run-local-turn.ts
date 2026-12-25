/**
 * One chat turn against a `local-browser` endpoint: stream from the user's
 * machine, then persist the finished turn through `chat_local_models.saveLocalTurn`.
 *
 * Framework-free so the whole decision table is unit-tested: what is saved on
 * success, on a stop, on a mid-stream failure, and what is NOT saved when the
 * server was never reached (the prompt goes back to the composer instead of
 * leaving a thread with an unanswered message behind).
 */
import type { LocalModelFacts } from "@neore/ai/models";

import type { LocalChatMessage, LocalChatPart } from "./local-client";
import { readLocalModelFacts, streamLocalChat } from "./local-client";
import type { LocalErrorInfo } from "./local-errors";
import { diagnoseLocalError, hasOwnAdvice } from "./local-errors";
import { imageToDataUrl } from "./local-images";
import type { LocalTokenCounts, LocalWait } from "./openai-sse";
import type { ReplyStopKind } from "./reply-guard";
import { createReplyGuard, dropTrailingHighSurrogate, LOCAL_IDLE_TIMEOUT_MS } from "./reply-guard";

/** How many earlier messages go to the local model as context. */
export const LOCAL_HISTORY_LIMIT = 40;

/** How many images of earlier messages go with a new prompt, newest first: each one costs a small model a large share of its window. */
export const LOCAL_HISTORY_IMAGE_LIMIT = 4;

/** The parts of a message this path reads: its files. */
export interface HistoryPart {
    filename?: string;
    mediaType?: string;
    type: string;
    url?: string;
}

export interface HistoryMessage {
    parts?: ReadonlyArray<HistoryPart>;
    role: string;
    text: string;
}

/** What a finished local reply reports: the server's own token counts, and times measured here. */
export interface LocalTurnUsage extends LocalTokenCounts {
    /** From the request to the end of the reply. */
    durationMs: number;
    /** From the request to the first token, reasoning included. */
    ttftMs?: number;
}

export interface SaveLocalTurnInput {
    error?: string;
    outcome: "aborted" | "complete" | "failed";
    prompt: string;
    reasoning?: string;
    reply: string;
    usage: LocalTurnUsage;
}

export interface RunLocalTurnOptions {
    /** Text attached to the prompt (a document's, a page's): the model reads it before the prompt, and it is not saved from here. */
    attachedText?: string;
    baseUrl: string;
    /** The words saved as a failed reply's error when the server gave no detail, and for a reply guard stop. Defaults to the kind. */
    describeError?: (info: LocalErrorInfo) => string;
    /** Diagnosis is injectable because the real one probes the network. */
    diagnose?: (error: unknown, baseUrl: string) => Promise<LocalErrorInfo>;
    /** Reads an image into the `data:` URL the server gets; injectable because the real one needs a browser. */
    encodeImage?: (source: Blob | string, signal?: AbortSignal) => Promise<string>;
    fetchImpl?: typeof fetch;
    history: ReadonlyArray<HistoryMessage>;
    /** The prompt's own images: files of this browser, or links to stored ones. */
    images?: ReadonlyArray<Blob | string>;
    modelId: string;
    /** A monotonic clock in milliseconds; injectable for tests. */
    now?: () => number;
    onUpdate: (text: string, reasoning: string) => void;
    /** The request waits for a server on the network; `undefined` once the model has it. */
    onWait?: (wait: LocalWait | undefined) => void;
    prompt: string;
    /** What the server says about the model, asked only when the turn has images. Defaults to asking it. */
    readFacts?: () => Promise<LocalModelFacts>;
    save: (input: SaveLocalTurnInput) => Promise<{ threadId: string }>;
    signal: AbortSignal;
    systemPrompt?: string;
}

export type RunLocalTurnResult =
    | { error?: LocalErrorInfo; outcome: "aborted" | "complete" | "failed"; saved: true; threadId: string }
    | { error: LocalErrorInfo; saved: false };

/** The link to a file part's image, or `undefined` for any other part. */
export const imageUrlOf = (part: HistoryPart): string | undefined =>
    part.type === "file" && part.mediaType?.startsWith("image/") === true && part.url ? part.url : undefined;

/** Whether a turn has an image to send, so the model is asked whether it reads them only then. */
const holdsImages = (history: ReadonlyArray<HistoryMessage>): boolean =>
    history.some((message) => message.role === "user" && message.parts?.some((part) => imageUrlOf(part) !== undefined) === true);

const IMAGE_LEFT_OUT = "[Attached image, not included]";

/** Stands in for a file the model does not get, so it does not answer as if nothing was attached. */
const leftOutNote = (part: HistoryPart): string => {
    if (imageUrlOf(part) !== undefined) {
        return IMAGE_LEFT_OUT;
    }

    return part.filename ? `[Attached file "${part.filename}", not included]` : "[Attached file, not included]";
};

/**
 * Earlier turns as the local server takes them. Only user/assistant rows with text or files survive: tool calls and empty
 * streaming placeholders mean nothing to a local model that was never offered those tools. The newest images a person attached go
 * along as links when `withImages` is set ({@link LOCAL_HISTORY_IMAGE_LIMIT}); every other file leaves a note in its place.
 */
export const buildLocalHistory = (
    messages: ReadonlyArray<HistoryMessage>,
    systemPrompt?: string,
    { limit = LOCAL_HISTORY_LIMIT, withImages = false }: { limit?: number; withImages?: boolean } = {},
): LocalChatMessage[] => {
    const turns: LocalChatMessage[] = [];
    let imagesLeft = withImages ? LOCAL_HISTORY_IMAGE_LIMIT : 0;

    // Newest first, so the images that fit are the latest ones.
    for (const message of messages.toReversed()) {
        if (turns.length === limit) {
            break;
        }

        if (message.role !== "user" && message.role !== "assistant") {
            continue;
        }

        const { parts = [] } = message;
        const images: LocalChatPart[] = [];
        const notes: string[] = [];

        for (const part of parts) {
            if (part.type !== "file") {
                continue;
            }

            const url = message.role === "user" ? imageUrlOf(part) : undefined;

            if (url !== undefined && imagesLeft > 0) {
                imagesLeft -= 1;
                images.push({ image_url: { url }, type: "image_url" });
            } else {
                notes.push(leftOutNote(part));
            }
        }

        const text = [message.text.trim(), ...notes].filter(Boolean).join("\n");

        if (images.length > 0) {
            turns.push({ content: [...(text ? [{ text, type: "text" as const }] : []), ...images], role: message.role });
        } else if (text) {
            turns.push({ content: text, role: message.role });
        }
    }

    const recent = turns.toReversed();

    return systemPrompt?.trim() ? [{ content: systemPrompt.trim(), role: "system" }, ...recent] : recent;
};

/** Reads the linked images of earlier turns in; one that can no longer be read (an expired link) leaves a note. */
const inlineHistoryImages = async (
    messages: ReadonlyArray<LocalChatMessage>,
    encodeImage: NonNullable<RunLocalTurnOptions["encodeImage"]>,
    signal: AbortSignal,
): Promise<LocalChatMessage[]> =>
    await Promise.all(
        messages.map(async (message) => {
            if (typeof message.content === "string") {
                return message;
            }

            const content = await Promise.all(
                message.content.map(async (part): Promise<LocalChatPart> => {
                    if (part.type === "text") {
                        return part;
                    }

                    try {
                        return { image_url: { url: await encodeImage(part.image_url.url, signal) }, type: "image_url" };
                    } catch (error) {
                        if (signal.aborted) {
                            throw error;
                        }

                        return { text: IMAGE_LEFT_OUT, type: "text" };
                    }
                }),
            );

            return { ...message, content };
        }),
    );

/** The messages of the request: the history, then the prompt with its images read in. */
const buildRequestMessages = async (
    { attachedText = "", encodeImage = imageToDataUrl, history, images = [], prompt: typed, systemPrompt }: RunLocalTurnOptions,
    facts: LocalModelFacts,
    signal: AbortSignal,
): Promise<LocalChatMessage[]> => {
    const prompt = attachedText === "" ? typed : `${attachedText}\n\n${typed}`;
    // Earlier images only go to a model known to read them: a server that says nothing may refuse the whole request for one.
    const earlier = await inlineHistoryImages(buildLocalHistory(history, systemPrompt, { withImages: facts.vision === true }), encodeImage, signal);

    if (images.length === 0) {
        return [...earlier, { content: prompt, role: "user" }];
    }

    const encoded = await Promise.all(images.map(async (image) => await encodeImage(image, signal)));

    return [
        ...earlier,
        {
            content: [
                ...(prompt.trim() ? [{ text: prompt, type: "text" as const }] : []),
                ...encoded.map((url): LocalChatPart => {
                    return { image_url: { url }, type: "image_url" };
                }),
            ],
            role: "user",
        },
    ];
};

export const runLocalTurn = async (options: RunLocalTurnOptions): Promise<RunLocalTurnResult> => {
    const {
        baseUrl,
        describeError = (info: LocalErrorInfo) => info.kind,
        diagnose = diagnoseLocalError,
        fetchImpl,
        history,
        images = [],
        modelId,
        now = () => performance.now(),
        onUpdate,
        onWait,
        prompt,
        save,
        readFacts = async () => await readLocalModelFacts(baseUrl, modelId, fetchImpl),
        signal,
    } = options;
    const facts = images.length > 0 || holdsImages(history) ? await readFacts() : {};

    // Said before anything is sent: the model would answer without the picture, or the server refuse the request.
    if (images.length > 0 && facts.vision === false) {
        return { error: { kind: "no-vision" }, saved: false };
    }

    let text = "";
    let reasoning = "";
    // The reply guard stops the stream through its own controller, so its stop reads as ours and not as the user's.
    const stream = new AbortController();
    const onUserAbort = () => {
        stream.abort();
    };
    const guard = createReplyGuard();
    // An object, not a `let`: the stop is set inside callbacks, which TypeScript does not follow.
    const state: {
        counts?: LocalTokenCounts;
        failure?: { error: unknown };
        firstTokenAt?: number;
        idleTimer?: ReturnType<typeof setTimeout>;
        startedAt: number;
        stop?: ReplyStopKind;
        /** The model asked for a tool: with no text, that is why the reply is empty. */
        toolCall?: true;
    } = { startedAt: 0 };

    const stopWith = (kind: ReplyStopKind) => {
        if (state.stop) {
            return;
        }

        state.stop = kind;
        clearTimeout(state.idleTimer);
        stream.abort();
    };

    const armIdle = () => {
        clearTimeout(state.idleTimer);
        state.idleTimer = setTimeout(stopWith, LOCAL_IDLE_TIMEOUT_MS, "idle");
    };

    if (signal.aborted) {
        stream.abort();
    } else {
        signal.addEventListener("abort", onUserAbort, { once: true });
    }

    try {
        const messages = await buildRequestMessages(options, facts, stream.signal);

        // The reply's own time starts with the request, not with reading the images in.
        state.startedAt = now();

        const result = await streamLocalChat({
            baseUrl,
            fetchImpl,
            messages,
            model: modelId,
            // The idle clock starts when the server answers: a request that is still being accepted is not a silent model.
            onDelta: (delta) => {
                // Tokens of a chunk that arrived after the stop are not part of the saved reply.
                if (state.stop) {
                    return;
                }

                state.firstTokenAt ??= now();

                // A chunk can carry the repeat that ends the reply, or the reasoning that passes its limit, and text past either:
                // keep only what comes up to the stop, so the saved reply stays within its limits.
                const repeat = guard.pushContent(delta.content);
                const overflow = guard.pushReasoning(delta.reasoning);

                text += repeat ? delta.content.slice(0, repeat.keep) : delta.content;
                reasoning += overflow ? delta.reasoning.slice(0, overflow.keep) : delta.reasoning;

                if (overflow) {
                    // An earlier delta may have ended on a high surrogate whose low half the limit cut off.
                    reasoning = dropTrailingHighSurrogate(reasoning);
                }

                onUpdate(text, reasoning);
                armIdle();

                const cause = repeat?.kind ?? overflow?.kind;

                if (cause) {
                    stopWith(cause);
                }
            },
            onOpen: armIdle,
            // Waiting for a turn is not a silent model: the clock starts again, and the reply's own time with the model's turn.
            onWait: (wait) => {
                state.startedAt = now();
                armIdle();
                onWait?.(wait);
            },
            signal: stream.signal,
        });

        state.counts = result.usage;
        state.toolCall = result.toolCall;
    } catch (error) {
        state.failure = { error };
    } finally {
        clearTimeout(state.idleTimer);
        signal.removeEventListener("abort", onUserAbort);
    }

    // Taken before the save and any diagnosis: neither is part of the reply.
    const usage: LocalTurnUsage = {
        ...state.counts,
        durationMs: Math.round(now() - state.startedAt),
        ...(state.firstTokenAt !== undefined && { ttftMs: Math.round(state.firstTokenAt - state.startedAt) }),
    };

    // A stream that ends on a repeat with no newline after it is still a loop: the guard checks its last line now.
    if (!state.stop && !state.failure && guard.finish()) {
        state.stop = "repeat-loop";
    }

    // The guard's stop wins over whatever the stream did next: a stream that ended on its own right after the stop is still a stop.
    if (state.stop) {
        const info: LocalErrorInfo = { kind: state.stop };
        const { threadId } = await save({ error: describeError(info), outcome: "failed", prompt, reasoning, reply: text, usage });

        return { error: info, outcome: "failed", saved: true, threadId };
    }

    if (state.failure) {
        const info = await diagnose(state.failure.error, baseUrl);

        if (info.kind === "aborted") {
            // A stop before the first token leaves nothing worth a thread entry.
            if (!text && !reasoning) {
                return { error: info, saved: false };
            }

            const { threadId } = await save({ outcome: "aborted", prompt, reasoning, reply: text, usage });

            return { outcome: "aborted", saved: true, threadId };
        }

        // Never reached the model: hand the prompt back rather than save half a turn.
        if (!text && !reasoning) {
            return { error: info, saved: false };
        }

        // The sentence for a cause we know what to do about; else the server's own words when it sent any; never a bare code.
        const { threadId } = await save({
            error: hasOwnAdvice(info.kind) ? describeError(info) : (info.detail ?? describeError(info)),
            outcome: "failed",
            prompt,
            reasoning,
            reply: text,
            usage,
        });

        return { error: info, outcome: "failed", saved: true, threadId };
    }

    // An answer with no text is no answer: Ollama ends a prompt that fills the window this way, with a normal 200.
    if (!text.trim()) {
        const info: LocalErrorInfo = { kind: state.toolCall ? "tool-format" : "empty" };

        if (!reasoning) {
            return { error: info, saved: false };
        }

        const { threadId } = await save({ error: describeError(info), outcome: "failed", prompt, reasoning, reply: text, usage });

        return { error: info, outcome: "failed", saved: true, threadId };
    }

    const { threadId } = await save({ outcome: "complete", prompt, reasoning, reply: text, usage });

    return { outcome: "complete", saved: true, threadId };
};
