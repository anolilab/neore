/**
 * The AI SDK side of the sensitive-term mask (`sensitive-terms.ts`): what a step's input is masked with, and what the
 * model's streamed text is restored with. Kept apart so the mask itself has no SDK types.
 *
 * Masking applies to the text a model reads. Structure is never masked: a role, a part's type tag, a tool name, a
 * tool-call id. A tool call's input is masked for the terms only (`maskTerms`): the model wrote it with placeholders, which
 * stay, and a term saved after the call was made is masked. A tool runs with the input as written, so a term never reaches
 * a tool through it.
 */
import type { LanguageModelV3, LanguageModelV3Content, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Instructions, ModelMessage, StreamTextTransform, SystemModelMessage, TextStreamPart, ToolResultPart, ToolSet } from "ai";

import type { SensitiveTermMask, SensitiveTermUnmaskStream } from "./sensitive-terms";

/** What a step gives the model: its system instructions and its messages. */
export interface ModelInput {
    instructions: Instructions | undefined;
    messages: ModelMessage[];
}

const maskToolOutput = (mask: SensitiveTermMask, output: ToolResultPart["output"]): ToolResultPart["output"] => {
    switch (output.type) {
        case "content": {
            return {
                ...output,
                value: output.value.map((part) => (part.type === "text" ? { ...part, text: mask.mask(part.text) } : part)),
            };
        }
        case "error-json":
        case "json": {
            return { ...output, value: maskJsonValue(mask, output.value) as typeof output.value };
        }
        case "error-text":
        case "text": {
            return { ...output, value: mask.mask(output.value) };
        }
        default: {
            return output;
        }
    }
};

/** Strings and keys inside a JSON value are data, so both are masked: a key can name a person's term too. */
const maskJsonValue = (mask: SensitiveTermMask, value: unknown): unknown => {
    if (typeof value === "string") {
        return mask.mask(value);
    }

    if (Array.isArray(value)) {
        return value.map((item) => maskJsonValue(mask, item));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [mask.mask(key), maskJsonValue(mask, inner)]));
    }

    return value;
};

/**
 * The terms in a value the model wrote, such as a saved tool-call input. The model already holds placeholders for the terms it
 * saw, which stay as they are; a term saved after the call was made is masked in place. Keys are masked too.
 */
const maskTermsInValue = (mask: SensitiveTermMask, value: unknown): unknown => {
    if (typeof value === "string") {
        return mask.maskTerms(value);
    }

    if (Array.isArray(value)) {
        return value.map((item) => maskTermsInValue(mask, item));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [mask.maskTerms(key), maskTermsInValue(mask, inner)]));
    }

    return value;
};

const maskMessage = (mask: SensitiveTermMask, message: ModelMessage): ModelMessage => {
    switch (message.role) {
        case "assistant": {
            return {
                ...message,
                content:
                    typeof message.content === "string"
                        ? mask.mask(message.content)
                        : message.content.map((part) => {
                              if (part.type === "text" || part.type === "reasoning") {
                                  return { ...part, text: mask.mask(part.text) };
                              }

                              if (part.type === "tool-result") {
                                  return { ...part, output: maskToolOutput(mask, part.output) };
                              }

                              if (part.type === "tool-call") {
                                  return { ...part, input: maskTermsInValue(mask, part.input) };
                              }

                              return part;
                          }),
            };
        }
        case "system": {
            return { ...message, content: mask.mask(message.content) };
        }
        case "tool": {
            return {
                ...message,
                content: message.content.map((part) => (part.type === "tool-result" ? { ...part, output: maskToolOutput(mask, part.output) } : part)),
            };
        }
        case "user": {
            return {
                ...message,
                content:
                    typeof message.content === "string"
                        ? mask.mask(message.content)
                        : message.content.map((part) => (part.type === "text" ? { ...part, text: mask.mask(part.text) } : part)),
            };
        }
        default: {
            // Every role is handled above; a message of another role has no model text this filter knows, so it passes unchanged.
            return message;
        }
    }
};

/**
 * The per-run filter a step's input goes through, last, after every other `prepareStep` hook and any steering message.
 * Each message and each instructions value is masked ONCE. The SDK carries a `prepareStep` override forward to the next
 * step, so a message this filter produced comes back to it, and a second pass would escape the placeholders it wrote.
 * Messages the model produced since are new objects, so they are masked on their first step. The filter is created per run.
 */
export const createModelInputFilter = (mask: SensitiveTermMask): ((input: ModelInput) => ModelInput) => {
    const produced = new WeakSet<object>();
    const producedText = new Set<string>();

    const maskOnce = <T extends object>(value: T, mapper: (item: T) => T): T => {
        if (produced.has(value)) {
            return value;
        }

        const masked = mapper(value);

        produced.add(masked);

        return masked;
    };

    const maskSystem = (message: SystemModelMessage): SystemModelMessage =>
        maskOnce(message, (item) => {
            return { ...item, content: mask.mask(item.content) };
        });

    const maskInstructions = (instructions: Instructions | undefined): Instructions | undefined => {
        if (instructions === undefined) {
            return undefined;
        }

        if (typeof instructions === "string") {
            if (producedText.has(instructions)) {
                return instructions;
            }

            const masked = mask.mask(instructions);

            producedText.add(masked);

            return masked;
        }

        if (Array.isArray(instructions)) {
            return instructions.map((message) => maskSystem(message));
        }

        return maskSystem(instructions);
    };

    return (input) => {
        return {
            instructions: maskInstructions(input.instructions),
            messages: input.messages.map((message) => maskOnce(message, (item) => maskMessage(mask, item))),
        };
    };
};

type BlockKind = "reasoning" | "text";

/** Where a stream part sits in a text or reasoning block: `start` opens it, `delta` carries text, `end` closes it. */
const BLOCK_EDGES = new Map<string, { edge: "delta" | "end" | "start"; kind: BlockKind }>([
    ["reasoning-delta", { edge: "delta", kind: "reasoning" }],
    ["reasoning-end", { edge: "end", kind: "reasoning" }],
    ["reasoning-start", { edge: "start", kind: "reasoning" }],
    ["text-delta", { edge: "delta", kind: "text" }],
    ["text-end", { edge: "end", kind: "text" }],
    ["text-start", { edge: "start", kind: "text" }],
]);

/** How one stream carries a text or reasoning delta, for the transform that restores them. */
interface DeltaCodec<PART> {
    /** A delta part for text released when its block closes: such text has no part of its own. */
    deltaPart: (kind: BlockKind, id: string, delta: string) => PART;
    /** The delta a part carries, or `undefined` for a part that carries none. */
    readDelta: (part: PART) => string | undefined;
    /** The part with its delta replaced. */
    writeDelta: (part: PART, delta: string) => PART;
}

/**
 * Restores the terms in a stream's text and reasoning blocks, before anything downstream sees them. A marker split across
 * deltas is held until it closes, and whatever a block still holds is released before its end part. Other parts pass through.
 */
const unmaskBlocks = <PART extends { id?: string; type: string }>(mask: SensitiveTermMask, codec: DeltaCodec<PART>): TransformStream<PART, PART> => {
    const open = new Map<string, { id: string; kind: BlockKind; stream: SensitiveTermUnmaskStream }>();

    return new TransformStream<PART, PART>({
        flush: (controller) => {
            for (const { id, kind, stream } of open.values()) {
                const rest = stream.flush();

                if (rest !== "") {
                    controller.enqueue(codec.deltaPart(kind, id, rest));
                }
            }

            open.clear();
        },
        transform: (part, controller) => {
            const edge = BLOCK_EDGES.get(part.type);

            if (edge === undefined || part.id === undefined) {
                controller.enqueue(part);

                return;
            }

            const { id } = part;
            const key = `${edge.kind}:${id}`;

            switch (edge.edge) {
                case "delta": {
                    const raw = codec.readDelta(part);

                    if (raw === undefined) {
                        controller.enqueue(part);

                        return;
                    }

                    const block = open.get(key);
                    const delta = block ? block.stream.write(raw) : raw;

                    if (delta !== "") {
                        controller.enqueue(codec.writeDelta(part, delta));
                    }

                    return;
                }

                case "start": {
                    open.set(key, { id, kind: edge.kind, stream: mask.unmaskStream() });
                    controller.enqueue(part);

                    return;
                }

                default: {
                    const block = open.get(key);

                    if (block) {
                        const rest = block.stream.flush();

                        if (rest !== "") {
                            controller.enqueue(codec.deltaPart(block.kind, block.id, rest));
                        }

                        open.delete(key);
                    }

                    controller.enqueue(part);
                }
            }
        },
    });
};

/**
 * Restores the terms in the model's streamed text and reasoning, before anything downstream sees it: the saved reply, the
 * steps the run keeps, and the client's stream. Tool parts pass through unchanged.
 */
export const createUnmaskTransform =
    <TOOLS extends ToolSet>(mask: SensitiveTermMask): StreamTextTransform<TOOLS> =>
    () =>
        unmaskBlocks<TextStreamPart<TOOLS>>(mask, {
            deltaPart: (kind, id, text) => (kind === "text" ? { id, text, type: "text-delta" } : { id, text, type: "reasoning-delta" }),
            readDelta: (part) => (part.type === "text-delta" || part.type === "reasoning-delta" ? part.text : undefined),
            writeDelta: (part, text) => (part.type === "text-delta" || part.type === "reasoning-delta" ? { ...part, text } : part),
        });

/**
 * The provider-level side, for a call made outside the agent loop (`generateText`, `generateObject`): the model is wrapped
 * once, so every step's prompt is masked and every text it writes is restored, whatever the call site looks like. The
 * prompt is masked per call with a fresh filter, from the SDK's own messages, which hold the person's real text.
 */
const maskProviderPrompt = (mask: SensitiveTermMask, prompt: LanguageModelV3Prompt): LanguageModelV3Prompt =>
    createModelInputFilter(mask)({ instructions: undefined, messages: prompt as unknown as ModelMessage[] }).messages as unknown as LanguageModelV3Prompt;

const unmaskProviderContent = (mask: SensitiveTermMask, content: LanguageModelV3Content): LanguageModelV3Content => {
    if (content.type === "text" || content.type === "reasoning") {
        return { ...content, text: mask.unmask(content.text) };
    }

    return content;
};

/** The provider stream's text and reasoning deltas, restored by `unmaskBlocks` like the agent's parts. */
const providerDeltas: DeltaCodec<LanguageModelV3StreamPart> = {
    deltaPart: (kind, id, delta) => (kind === "text" ? { delta, id, type: "text-delta" } : { delta, id, type: "reasoning-delta" }),
    readDelta: (part) => (part.type === "text-delta" || part.type === "reasoning-delta" ? part.delta : undefined),
    writeDelta: (part, delta) => (part.type === "text-delta" || part.type === "reasoning-delta" ? { ...part, delta } : part),
};

/**
 * `model` with the person's terms masked on the way in and restored on the way out. Without a mask it is `model` itself.
 * A V3 model in and out, so a call site typed for V3 keeps its type. Tool-call inputs are not restored (see above).
 */
export const withSensitiveTerms = (model: LanguageModelV3, mask: SensitiveTermMask | undefined): LanguageModelV3 => {
    if (!mask) {
        return model;
    }

    return {
        doGenerate: async (options) => {
            const result = await model.doGenerate({ ...options, prompt: maskProviderPrompt(mask, options.prompt) });

            return { ...result, content: result.content.map((content) => unmaskProviderContent(mask, content)) };
        },
        doStream: async (options) => {
            const result = await model.doStream({ ...options, prompt: maskProviderPrompt(mask, options.prompt) });

            return { ...result, stream: result.stream.pipeThrough(unmaskBlocks(mask, providerDeltas)) };
        },
        modelId: model.modelId,
        provider: model.provider,
        specificationVersion: "v3",
        get supportedUrls() {
            return model.supportedUrls;
        },
    };
};
