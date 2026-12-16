/**
 * The AI SDK side of the sensitive-term mask (`sensitive-terms.ts`): what a step's input is masked with, and what the
 * model's streamed text is restored with. Kept apart so the mask itself has no SDK types.
 *
 * Masking applies to the text a model reads. Structure is never masked: a role, a part's type tag, a tool name, a
 * tool-call id, and the input of a tool call. The model wrote that input, so it already holds placeholders, and a tool runs
 * with it as written, so a term never reaches a tool through it.
 */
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

/** Strings inside a JSON value are data, so they are masked; the keys are the tool's own shape and are left as they are. */
const maskJsonValue = (mask: SensitiveTermMask, value: unknown): unknown => {
    if (typeof value === "string") {
        return mask.mask(value);
    }

    if (Array.isArray(value)) {
        return value.map((item) => maskJsonValue(mask, item));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, maskJsonValue(mask, inner)]));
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

/**
 * Restores the terms in the model's streamed text and reasoning, before anything downstream sees it: the saved reply, the
 * steps the run keeps, and the client's stream. Tool parts pass through unchanged. A marker split across deltas is held
 * until it closes, and whatever a block still holds is released before its end part.
 */
export const createUnmaskTransform =
    <TOOLS extends ToolSet>(mask: SensitiveTermMask): StreamTextTransform<TOOLS> =>
    () => {
        const open = new Map<string, { id: string; kind: "reasoning" | "text"; stream: SensitiveTermUnmaskStream }>();

        return new TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>>({
            flush: (controller) => {
                for (const { id, kind, stream } of open.values()) {
                    const rest = stream.flush();

                    if (rest !== "") {
                        controller.enqueue(kind === "text" ? { id, text: rest, type: "text-delta" } : { id, text: rest, type: "reasoning-delta" });
                    }
                }

                open.clear();
            },
            transform: (part, controller) => {
                switch (part.type) {
                    case "reasoning-delta":
                    case "text-delta": {
                        const block = open.get(`${part.type === "text-delta" ? "text" : "reasoning"}:${part.id}`);
                        const text = block ? block.stream.write(part.text) : part.text;

                        if (text !== "") {
                            controller.enqueue({ ...part, text });
                        }

                        return;
                    }

                    case "reasoning-end":
                    case "text-end": {
                        const key = `${part.type === "text-end" ? "text" : "reasoning"}:${part.id}`;
                        const block = open.get(key);

                        if (block) {
                            const rest = block.stream.flush();

                            if (rest !== "") {
                                controller.enqueue(
                                    block.kind === "text"
                                        ? { id: part.id, text: rest, type: "text-delta" }
                                        : { id: part.id, text: rest, type: "reasoning-delta" },
                                );
                            }

                            open.delete(key);
                        }

                        controller.enqueue(part);

                        return;
                    }

                    case "reasoning-start":
                    case "text-start": {
                        const kind = part.type === "text-start" ? "text" : "reasoning";

                        open.set(`${kind}:${part.id}`, { id: part.id, kind, stream: mask.unmaskStream() });
                        controller.enqueue(part);

                        return;
                    }

                    default: {
                        controller.enqueue(part);
                    }
                }
            },
        });
    };
