/**
 * The AI SDK side of the sensitive-term mask (`sensitive-terms.ts`): what a step's input is masked with, and what the
 * model's streamed text is restored with. Kept apart so the mask itself has no SDK types.
 *
 * Masking applies to the text a model reads. Structure is never masked: a role, a part's type tag, a tool name, a
 * tool-call id. A tool call's input is masked for the terms only (`maskTerms`): the model wrote it with placeholders, which
 * stay, and a term saved after the call was made is masked. A tool runs with the input as written, so a term never reaches
 * a tool through it.
 */
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Content, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Instructions, ModelMessage, StreamTextTransform, SystemModelMessage, TextStreamPart, ToolResultPart, ToolSet } from "ai";

import type { SensitiveTermMask, SensitiveTermUnmaskStream, TermEncoder } from "./sensitive-terms";

import { jsonStringContent } from "./sensitive-terms";
import { withoutRecordings } from "./voice-note";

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
            return { ...output, value: mapJsonText(output.value, mask.mask) as typeof output.value };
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

/**
 * Applies `maskText` to every string in a JSON value, keys included: a key can name a person's term too. The tool's own
 * shape is left as it is.
 */
const mapJsonText = (value: unknown, maskText: (text: string) => string): unknown => {
    if (typeof value === "string") {
        return maskText(value);
    }

    // A number holding a term (digits) is masked as its text, so the term does not reach the model as a number.
    if (typeof value === "number") {
        const text = String(value);
        const masked = maskText(text);

        return masked === text ? value : masked;
    }

    if (Array.isArray(value)) {
        return value.map((item) => mapJsonText(item, maskText));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [maskText(key), mapJsonText(inner, maskText)]));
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

                              // The model wrote this input with placeholders, which `maskTerms` leaves alone; a term saved since is masked.
                              if (part.type === "tool-call") {
                                  return { ...part, input: mapJsonText(part.input, mask.maskTerms) };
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
                        : // A term said aloud cannot be masked, so a recording stays here and its masked transcript goes.
                          withoutRecordings(message.content).map((part) => (part.type === "text" ? { ...part, text: mask.mask(part.text) } : part)),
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
export const createModelInputFilter = (
    inner: SensitiveTermMask,
    { adoptStored = false }: { adoptStored?: boolean } = {},
): ((input: ModelInput) => ModelInput) => {
    // Only the agent loop turns this on: its reply is read by the person whose terms these are (`shared-thread-live.ts`), so their
    // own stored placeholders the model echoes may be restored there. A utility call's output goes elsewhere and keeps them as they are.
    const mask: SensitiveTermMask = adoptStored
        ? {
              ...inner,
              mask: (text) => {
                  inner.adopt(text);

                  return inner.mask(text);
              },
              maskTerms: (text) => {
                  inner.adopt(text);

                  return inner.maskTerms(text);
              },
          }
        : inner;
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
const unmaskBlocks = <PART extends { id?: string; type: string }>(
    mask: SensitiveTermMask,
    codec: DeltaCodec<PART>,
    encode?: TermEncoder,
): TransformStream<PART, PART> => {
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

                    // A delta with no start part still holds placeholders: its block is opened here, so a split marker is held until it closes.
                    const block = open.get(key) ?? { id, kind: edge.kind, stream: mask.unmaskStream(edge.kind === "text" ? encode : undefined) };

                    open.set(key, block);

                    const delta = block.stream.write(raw);

                    if (delta !== "") {
                        controller.enqueue(codec.writeDelta(part, delta));
                    }

                    return;
                }

                case "start": {
                    open.set(key, { id, kind: edge.kind, stream: mask.unmaskStream(edge.kind === "text" ? encode : undefined) });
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

/** The words of a JSON schema the model reads: its `description` and `title` strings, at any depth. Names, types and enum values are the tool's contract, so they stay. */
const SCHEMA_TEXT_KEYS = new Set(["description", "title"]);

/** The values a JSON schema fixes for the model to write: a tool offered with a term in one is dropped, never masked. */
const SCHEMA_LITERAL_KEYS = new Set(["const", "enum"]);

/** One keyword of a schema, masked: its literal values are kept, its text is masked, and anything else is walked. */
const maskSchemaEntry = (mask: SensitiveTermMask, key: string, value: unknown): unknown => {
    if (SCHEMA_LITERAL_KEYS.has(key)) {
        return value;
    }

    if (SCHEMA_TEXT_KEYS.has(key) && typeof value === "string") {
        return mask.mask(value);
    }

    return maskSchemaText(mask, value);
};

const maskSchemaText = (mask: SensitiveTermMask, schema: unknown): unknown => {
    if (Array.isArray(schema)) {
        return schema.map((item: unknown) => maskSchemaText(mask, item));
    }

    if (typeof schema !== "object" || schema === null) {
        return schema;
    }

    return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, maskSchemaEntry(mask, key, value)]));
};

/** Whether any property name in a JSON schema, at any depth, holds a term (a `properties` key, not a JSON Schema keyword). */
const schemaKeysHoldTerm = (mask: SensitiveTermMask, schema: unknown): boolean => {
    if (Array.isArray(schema)) {
        return schema.some((item: unknown) => schemaKeysHoldTerm(mask, item));
    }

    if (typeof schema !== "object" || schema === null) {
        return false;
    }

    const { properties } = schema as { properties?: unknown };

    if (typeof properties === "object" && properties !== null && Object.keys(properties).some((key) => mask.mask(key) !== key)) {
        return true;
    }

    return Object.values(schema).some((value: unknown) => schemaKeysHoldTerm(mask, value));
};

/**
 * Whether a `const` or `enum` value of a JSON schema, at any depth, holds a term. The value is JSON text here, so a string or a
 * key that spells a term is found in it.
 */
const schemaLiteralHoldsTerm = (mask: SensitiveTermMask, schema: unknown): boolean => {
    if (Array.isArray(schema)) {
        return schema.some((item: unknown) => schemaLiteralHoldsTerm(mask, item));
    }

    if (typeof schema !== "object" || schema === null) {
        return false;
    }

    return Object.entries(schema).some(([key, value]: [string, unknown]) => {
        if (!SCHEMA_LITERAL_KEYS.has(key)) {
            return schemaLiteralHoldsTerm(mask, value);
        }

        const json = JSON.stringify(value) ?? "";

        return mask.mask(json) !== json;
    });
};

/**
 * A function tool whose name, a property name in its schema, or a value the schema fixes (`const`, `enum`) holds a term is not
 * offered: those are the tool's contract, and a model could only see the term in them. The tool stays in the run; only the
 * model's offer of it is withheld.
 */
const toolNamesATerm = (mask: SensitiveTermMask, tool: { inputSchema: unknown; name: string }): boolean =>
    mask.mask(tool.name) !== tool.name || schemaKeysHoldTerm(mask, tool.inputSchema) || schemaLiteralHoldsTerm(mask, tool.inputSchema);

type OfferedTool = NonNullable<LanguageModelV3CallOptions["tools"]>[number];

/**
 * The tools and tool choice a call offers the model: a function tool that names a term is dropped, and each kept function
 * tool has the words the model reads masked (its description and its schema's text). A forced choice of a dropped tool
 * falls back to automatic, and no tools means no choice.
 */
const maskCallTools = (
    mask: SensitiveTermMask,
    options: Pick<LanguageModelV3CallOptions, "toolChoice" | "tools">,
): Pick<LanguageModelV3CallOptions, "toolChoice" | "tools"> => {
    const dropped = new Set<string>();
    const tools = options.tools?.flatMap((tool): OfferedTool[] => {
        if (tool.type !== "function") {
            return [tool];
        }

        if (toolNamesATerm(mask, tool)) {
            dropped.add(tool.name);

            return [];
        }

        return [
            {
                ...tool,
                description: tool.description === undefined ? undefined : mask.mask(tool.description),
                inputSchema: maskSchemaText(mask, tool.inputSchema) as typeof tool.inputSchema,
            },
        ];
    });

    if (dropped.size === 0) {
        return { toolChoice: options.toolChoice, tools };
    }

    if (!tools || tools.length === 0) {
        return { toolChoice: undefined, tools: undefined };
    }

    const toolChoice = options.toolChoice?.type === "tool" && dropped.has(options.toolChoice.toolName) ? { type: "auto" as const } : options.toolChoice;

    return { toolChoice, tools };
};

const unmaskProviderContent = (mask: SensitiveTermMask, content: LanguageModelV3Content, encode?: TermEncoder): LanguageModelV3Content => {
    if (content.type === "text") {
        return { ...content, text: mask.unmask(content.text, encode) };
    }

    if (content.type === "reasoning") {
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
 * `asJson` marks an answer the caller parses as JSON from its text, for a call that sets no response format.
 */
export const withSensitiveTerms = (model: LanguageModelV3, mask: SensitiveTermMask | undefined, asJson = false): LanguageModelV3 => {
    if (!mask) {
        return model;
    }

    // A JSON response (`generateObject`) is restored with the terms escaped for a JSON string, so a term with quotes keeps the JSON valid.
    return {
        doGenerate: async (options) => {
            const result = await model.doGenerate({ ...options, ...maskCallTools(mask, options), prompt: maskProviderPrompt(mask, options.prompt) });
            const encode = asJson || options.responseFormat?.type === "json" ? jsonStringContent : undefined;

            return { ...result, content: result.content.map((content) => unmaskProviderContent(mask, content, encode)) };
        },
        doStream: async (options) => {
            const result = await model.doStream({ ...options, ...maskCallTools(mask, options), prompt: maskProviderPrompt(mask, options.prompt) });
            const encode = asJson || options.responseFormat?.type === "json" ? jsonStringContent : undefined;

            return { ...result, stream: result.stream.pipeThrough(unmaskBlocks(mask, providerDeltas, encode)) };
        },
        modelId: model.modelId,
        provider: model.provider,
        specificationVersion: "v3",
        get supportedUrls() {
            return model.supportedUrls;
        },
    };
};
