/** Type and size checks on what the device window sends about inference servers. The registry judges the content. */
import type { ServerChange, ServerInput } from "./registry";
import { MAX_KEY_LENGTH, MAX_LIMIT } from "./registry";

const MAX_ADDRESS_LENGTH = 2048;
const MAX_AGENT_KEY = 128;
const MAX_MODEL_ID = 512;
const MAX_NAME_INPUT = 200;
const SERVER_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
const PRINTABLE_KEY = /^[\u{21}-\u{7E}]*$/u;

export type InferenceRequest =
    | { action: "add"; server: ServerInput }
    | { action: "agents"; enabled: boolean }
    | { action: "chats"; enabled: boolean }
    | { action: "enable"; enabled: boolean }
    | { action: "link"; agentKey: string; id: string; model: string }
    | { action: "refresh"; id?: string }
    | { action: "remove"; id: string }
    | { action: "unlink"; agentKey: string }
    | { action: "update"; change: ServerChange; id: string };

const invalid = (what: string): Error => new Error(`inference: ${what} is invalid`);

const optionalText = (value: unknown, what: string, max: number): string | undefined => {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "string" || value.length > max) {
        throw invalid(what);
    }

    return value;
};

const requiredText = (value: unknown, what: string, max: number): string => {
    const text = optionalText(value, what, max);

    if (text === undefined || text.trim() === "") {
        throw invalid(what);
    }

    return text;
};

/** A key travels in a header: only printable characters, so it can neither end the header nor be refused by Node later. */
const readKey = (value: unknown): string | undefined => {
    const key = optionalText(value, "key", MAX_KEY_LENGTH)?.trim();

    if (key !== undefined && !PRINTABLE_KEY.test(key)) {
        throw invalid("key");
    }

    return key;
};

export const readServerId = (value: unknown): string => {
    if (typeof value !== "string" || !SERVER_ID.test(value)) {
        throw invalid("server");
    }

    return value;
};

/** `null` clears a setting, absent leaves it. */
const readLimit = (value: unknown): number | null | undefined => {
    if (value === undefined || value === null) {
        return value;
    }

    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
        throw invalid("number of requests");
    }

    return value;
};

const readChange = (value: Partial<Record<keyof ServerChange, unknown>>): ServerChange => {
    const address = optionalText(value.address, "address", MAX_ADDRESS_LENGTH);
    const key = readKey(value.key);
    const name = optionalText(value.name, "name", MAX_NAME_INPUT);
    const limit = readLimit(value.limit);
    const fallbackId = value.fallbackId === undefined || value.fallbackId === null ? value.fallbackId : readServerId(value.fallbackId);

    return {
        ...(address !== undefined && { address }),
        ...(fallbackId !== undefined && { fallbackId }),
        ...(key !== undefined && { key }),
        ...(limit !== undefined && { limit }),
        ...(name !== undefined && { name }),
    };
};

export const readInferenceRequest = (value: unknown): InferenceRequest => {
    const request = (value ?? {}) as { [Key in "action" | "address" | "agentKey" | "enabled" | "fallbackId" | "id" | "key" | "limit" | "model" | "name"]?: unknown };

    switch (request.action) {
        case "add": {
            const key = readKey(request.key);

            return {
                action: "add",
                server: {
                    address: requiredText(request.address, "address", MAX_ADDRESS_LENGTH),
                    name: optionalText(request.name, "name", MAX_NAME_INPUT) ?? "",
                    ...(key !== undefined && { key }),
                },
            };
        }
        case "agents":
        case "chats":
        case "enable": {
            if (typeof request.enabled !== "boolean") {
                throw invalid("switch");
            }

            return { action: request.action, enabled: request.enabled };
        }
        case "link": {
            return {
                action: "link",
                agentKey: requiredText(request.agentKey, "agent", MAX_AGENT_KEY),
                id: readServerId(request.id),
                model: requiredText(request.model, "model", MAX_MODEL_ID),
            };
        }
        case "refresh": {
            return { action: "refresh", ...(request.id !== undefined && { id: readServerId(request.id) }) };
        }
        case "remove": {
            return { action: "remove", id: readServerId(request.id) };
        }
        case "unlink": {
            return { action: "unlink", agentKey: requiredText(request.agentKey, "agent", MAX_AGENT_KEY) };
        }
        case "update": {
            return { action: "update", change: readChange(request), id: readServerId(request.id) };
        }
        default: {
            throw invalid("action");
        }
    }
};
