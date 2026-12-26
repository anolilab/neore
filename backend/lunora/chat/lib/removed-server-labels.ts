/**
 * Takes the names of a deleted person's own MCP servers out of their saved tool calls and the results of those: a name a person
 * chose ("anna-gmail") can say who they were. The call, its input, what it returned and the tool's own name stay.
 *
 * A server's name is in the runtime name (`mcp_<server>__<tool>`), which the clients parse when nothing else labels a call, so the
 * server's part becomes `removed`; in the stamped label (`lib/mcp-tool-labels.ts`; a paired computer's name is stamped the same
 * way); in the answer of a failed call, which can name the server, its address or the account, so it is replaced whole, also under a
 * catalogue connector's name, which a person's own server can carry too; in the reason of an approval; in the list `findTools` answers; and in the input and result of the secret tools.
 *
 * A catalogue connector keeps its name: it is the same for everybody. Pure, and safe to repeat.
 */
import { REMOVED_SERVER_LABEL, REMOVED_SERVER_PREFIX, REMOVED_SERVER_TOOL_NAME } from "@neore/ai/utils";

import { CONNECTOR_CATALOG } from "../../connectors/seed";
import { omit } from "../../lib/collections";
import { redactSecrets } from "../../lib/secret-redaction";
import { REQUEST_SECRET_TOOL_NAME, SET_MCP_SERVER_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import { mcpBaseToolName, providerToolName } from "./mcp-tool-name";
import type { SnapshotMessage, SnapshotPart } from "./snapshot-validators";
import { FIND_TOOLS } from "./tool-discovery";

/** A call that lost a name, by its id: what its result, which can be another row, is found and cleaned by. */
export type RemovedCalls = Map<string, { newName: string; serverNames: string[]; toolName: string }>;

/** What a rewrite took out, for the copies that say a call by its runtime name only. */
export interface RemovedNames {
    /** How replaced answers of tools that keep their name started, as a frozen link writes a string. */
    failedTexts: Set<string>;
    serverNames: Set<string>;
    toolNames: Set<string>;
}

export const REMOVED_CALL_ERROR = "The tool call failed.";

interface Part {
    input?: unknown;
    isError?: boolean;
    output?: { reason?: string; type?: string; value?: unknown };
    providerOptions?: Record<string, Record<string, unknown>>;
    reason?: unknown;
    result?: unknown;
    toolCallId?: unknown;
    toolName?: unknown;
    type?: unknown;
}

const CATALOGUE_NAMES: ReadonlySet<string> = new Set(CONNECTOR_CATALOG.map((connector) => connector.name));
const CATALOGUE_PREFIXES = CONNECTOR_CATALOG.map((connector) => mcpBaseToolName(connector.name, ""));
const SECRET_SERVER_TOOLS: ReadonlySet<string> = new Set([REQUEST_SECRET_TOOL_NAME, SET_MCP_SERVER_SECRET_TOOL_NAME]);
const RUNTIME_NAMES = /mcp_[\w-]+/gu;
/** The fewest characters of a replaced answer that tell it apart from other text, and the most that are looked for. */
const FAILED_TEXT_MIN = 8;
const FAILED_TEXT_MAX = 80;

/** A runtime name that says the name of a server the person chose. A tool of theirs with `__` in it counts as one: the two cannot be told apart. */
const isOwnRuntimeName = (name: string): boolean =>
    name.startsWith("mcp_") &&
    name.includes("__") &&
    !name.startsWith(REMOVED_SERVER_PREFIX) &&
    CATALOGUE_PREFIXES.every((prefix) => !name.startsWith(prefix) || name.slice(prefix.length).includes("__"));

/** Any spelling of a name: "anna-gmail" is also "Anna Gmail" and "anna_gmail". A name of symbols alone is matched as it is. */
const mentionOf = (name: string): RegExp | undefined => {
    const words = name.match(/[\p{L}\p{N}]+/gu);

    if (words) {
        return new RegExp(String.raw`(?<![\p{L}\p{N}])${words.join(String.raw`[^\p{L}\p{N}]*`)}(?![\p{L}\p{N}])`, "giu");
    }

    return name.trim() === "" ? undefined : new RegExp(name.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`), "gu");
};

const isMentioned = (text: string, serverName: string): boolean => {
    const mention = mentionOf(serverName);

    return mention !== undefined && mention.test(text);
};

const lettersAndDigits = (text: string): string => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "");

/** Whether a tool's name holds its server's, however the two are cut into words: "annaSearch" holds "anna". */
const holdsName = (toolName: string, serverName: string): boolean => {
    const name = lettersAndDigits(serverName);

    return name !== "" && lettersAndDigits(toolName).includes(name);
};

/** The server's part of a runtime name, sanitised as it is there. */
const serverPartOf = (runtimeName: string): string => runtimeName.slice("mcp_".length, runtimeName.indexOf("__"));

/**
 * What an own server's runtime name becomes. The tool's part stays, unless it repeats the server's or the two cannot be told apart.
 * Read from the name alone, so a call and a result found apart from it get the same one.
 */
const removedRuntimeName = (name: string): string => {
    const [, tool, ...more] = name.split("__");

    return !tool || more.length > 0 || holdsName(tool, serverPartOf(name)) ? REMOVED_SERVER_TOOL_NAME : providerToolName(`${REMOVED_SERVER_PREFIX}${tool}`);
};

/** `text` without the person's runtime names, and without any spelling of the server names. */
export const withoutNames = (text: string, serverNames: Iterable<string>): string => {
    let result = text.replaceAll(RUNTIME_NAMES, (name) => (isOwnRuntimeName(name) ? removedRuntimeName(name) : name));

    for (const name of serverNames) {
        const mention = mentionOf(name);

        if (mention) {
            result = result.replaceAll(mention, () => REMOVED_SERVER_LABEL);
        }
    }

    return result;
};

/** Every string in `value`, changed; `type` and `kind` say what a part is, never what a person wrote. */
const mapStrings = (value: unknown, change: (text: string) => string): unknown => {
    if (typeof value === "string") {
        return change(value);
    }

    if (Array.isArray(value)) {
        return value.map((entry) => mapStrings(entry, change));
    }

    if (typeof value === "object" && value !== null) {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, key === "type" || key === "kind" ? entry : mapStrings(entry, change)]));
    }

    return value;
};

/** Notes how the strings of a replaced answer read in a frozen link (`chat/lib/snapshot.ts` redacts each and writes them as JSON). */
const noteFailedTexts = (value: unknown, removed: RemovedNames): void => {
    mapStrings(value, (text) => {
        if (text.length >= FAILED_TEXT_MIN) {
            removed.failedTexts.add(JSON.stringify(redactSecrets(text)).slice(1, -1).slice(0, FAILED_TEXT_MAX));
        }

        return text;
    });
};

/** The `server` a secret tool names, wherever it is in its input or result: collected, and replaced. */
const withoutServerKeys = (value: unknown, found: Set<string>): unknown => {
    if (Array.isArray(value)) {
        return value.map((entry) => withoutServerKeys(entry, found));
    }

    if (typeof value !== "object" || value === null) {
        return value;
    }

    return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => {
            if (key === "server" && typeof entry === "string") {
                if (entry !== REMOVED_SERVER_LABEL && !CATALOGUE_NAMES.has(entry)) {
                    found.add(entry);
                }

                return [key, CATALOGUE_NAMES.has(entry) ? entry : REMOVED_SERVER_LABEL];
            }

            return [key, withoutServerKeys(entry, found)];
        }),
    );
};

/** The tools `findTools` answers: the person's own lose their server, and the description their server wrote. */
const withoutListedNames = (value: unknown, removed: RemovedNames): unknown => {
    if (typeof value === "string") {
        return value.replaceAll(RUNTIME_NAMES, (name) => {
            if (!isOwnRuntimeName(name)) {
                return name;
            }

            removed.toolNames.add(name);
            removed.serverNames.add(serverPartOf(name));

            return removedRuntimeName(name);
        });
    }

    if (Array.isArray(value)) {
        return value.map((entry) => withoutListedNames(entry, removed));
    }

    if (typeof value !== "object" || value === null) {
        return value;
    }

    const { description, name } = value as { description?: unknown; name?: unknown };
    const isOwnTool = typeof name === "string" && isOwnRuntimeName(name) && description !== undefined;

    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, isOwnTool && key === "description" ? "" : withoutListedNames(entry, removed)]));
};

const rewriteCall = (part: Part, calls: RemovedCalls, removed: RemovedNames): Part => {
    if (typeof part.toolName !== "string" || typeof part.toolCallId !== "string") {
        return part;
    }

    const { toolCallId, toolName } = part;

    if (SECRET_SERVER_TOOLS.has(toolName)) {
        const found = new Set<string>();
        const input = withoutServerKeys(part.input, found);

        if (found.size === 0) {
            return part;
        }

        calls.set(toolCallId, { newName: toolName, serverNames: [...found], toolName });

        for (const name of found) {
            removed.serverNames.add(name);
        }

        return { ...part, input: mapStrings(input, (text) => withoutNames(text, found)) };
    }

    const neore = part.providerOptions?.neore;

    // Rewritten on an earlier pass: all that can be left is a result saved since.
    if (neore?.mcpServerRemoved === true) {
        calls.set(toolCallId, { newName: toolName, serverNames: [], toolName });

        return part;
    }

    const label = typeof neore?.mcpServerName === "string" ? neore.mcpServerName : undefined;
    const isOwn = isOwnRuntimeName(toolName);

    if (!isOwn && (label === undefined || CATALOGUE_NAMES.has(label))) {
        return part;
    }

    const serverNames = [label, isOwn ? serverPartOf(toolName) : undefined].filter((name) => name !== undefined);
    const mcpToolName = neore?.mcpToolName;
    const isNameKept = typeof mcpToolName === "string" && serverNames.every((name) => !holdsName(mcpToolName, name));
    // The label says the server and the tool whole, where a long runtime name is cut.
    const isNameHeld = typeof mcpToolName === "string" && !isNameKept;
    const renamed = isNameHeld ? REMOVED_SERVER_TOOL_NAME : removedRuntimeName(toolName);
    const newName = isOwn ? renamed : toolName;
    const approval = neore?.autoApproval as { reason?: unknown } | undefined;

    calls.set(toolCallId, { newName, serverNames, toolName });

    for (const name of serverNames) {
        removed.serverNames.add(name);
    }

    if (isOwn) {
        removed.toolNames.add(toolName);
    }

    return {
        ...part,
        providerOptions: {
            ...part.providerOptions,
            neore: {
                ...omit(neore ?? {}, ["mcpToolName"]),
                ...(approval && {
                    autoApproval: { ...approval, ...(typeof approval.reason === "string" && { reason: withoutNames(approval.reason, serverNames) }) },
                }),
                mcpServerName: REMOVED_SERVER_LABEL,
                mcpServerRemoved: true,
                // The tool's own name, unless it repeats the server's.
                ...(isNameKept && { mcpToolName }),
            },
        },
        toolName: newName,
    };
};

/** A failed call's answer: the transport's error, ours, or the server's own. */
const isFailure = (part: Part): boolean =>
    part.isError === true ||
    part.output?.type === "error-text" ||
    part.output?.type === "error-json" ||
    (part.output?.value as { isError?: unknown } | null | undefined)?.isError === true;

const rewriteResult = (part: Part, calls: RemovedCalls, removed: RemovedNames, ownRow: boolean): Part => {
    if (typeof part.toolName !== "string") {
        return part;
    }

    const { toolName } = part;
    const call = typeof part.toolCallId === "string" ? calls.get(part.toolCallId) : undefined;
    const isOwn = isOwnRuntimeName(toolName);
    // The id says which call. The name only keeps a reused id off another tool's result: a result saved after its call lost its name
    // still says the old one.
    const isAnswer =
        call !== undefined &&
        (toolName === call.toolName ||
            toolName.startsWith(REMOVED_SERVER_PREFIX) ||
            (isOwn && (call.newName === REMOVED_SERVER_TOOL_NAME || removedRuntimeName(toolName) === call.newName)));

    // On somebody else's row only the results of the person's calls are touched: their other results are about their own servers.
    if (!ownRow && !isAnswer) {
        return part;
    }

    if (toolName === FIND_TOOLS) {
        return {
            ...part,
            ...(part.output !== undefined && { output: withoutListedNames(part.output, removed) as Part["output"] }),
            ...(part.result !== undefined && { result: withoutListedNames(part.result, removed) }),
        };
    }

    const isSecretTool = SECRET_SERVER_TOOLS.has(toolName);
    const isRemovedServer = !isSecretTool && (isOwn || toolName.startsWith(REMOVED_SERVER_PREFIX) || isAnswer);
    const serverNames = new Set(isAnswer ? call.serverNames : []);
    let { input, output, result } = part;

    if (isSecretTool) {
        // A step's result repeats the input of its call.
        input = withoutServerKeys(input, serverNames);
        output = withoutServerKeys(output, serverNames) as Part["output"];
        result = withoutServerKeys(result, serverNames);
    }

    const scrub = (value: unknown): unknown =>
        mapStrings(value, (text) => {
            // An error can list every tool the model was offered.
            const listed = text.match(RUNTIME_NAMES) ?? [];

            for (const name of listed) {
                if (isOwnRuntimeName(name)) {
                    removed.toolNames.add(name);
                }
            }

            return withoutNames(text, serverNames);
        });

    if (isSecretTool) {
        input = scrub(input);
    }

    if (isFailure(part) && (isRemovedServer || toolName.startsWith("mcp_"))) {
        // A removed name's frozen entry loses its details anyway; a kept one is told apart by what it said.
        if (!isRemovedServer) {
            noteFailedTexts(part.output?.value ?? part.result, removed);
        }

        output = { type: "error-text", value: REMOVED_CALL_ERROR };
        result = result === undefined ? undefined : REMOVED_CALL_ERROR;
    } else if (isFailure(part) || isSecretTool || output?.type === "execution-denied") {
        output = scrub(output) as Part["output"];
        result = scrub(result);
    }

    if (isOwn) {
        removed.toolNames.add(toolName);
        removed.serverNames.add(serverPartOf(toolName));
    }

    const renamed = isOwn ? removedRuntimeName(toolName) : toolName;

    return {
        ...part,
        ...(input !== undefined && { input }),
        ...(output !== undefined && { output }),
        ...(result !== undefined && { result }),
        // The call's new name, so the two still pair.
        toolName: isAnswer ? call.newName : renamed,
    };
};

const rewrite = (content: unknown, calls: RemovedCalls, removed: RemovedNames, ownRow: boolean): unknown[] | undefined => {
    if (!Array.isArray(content)) {
        return undefined;
    }

    let next = content.map((part: Part) => {
        if (part?.type === "tool-result") {
            return rewriteResult(part, calls, removed, ownRow);
        }

        return part?.type === "tool-call" && ownRow ? rewriteCall(part, calls, removed) : part;
    });
    const isAnswering = next.some((part: Part, index) => part !== content[index]);

    // The reason of an approval is saved beside the result, and shown on the call again.
    if (ownRow || isAnswering) {
        const serverNames = [...calls.values()].flatMap((call) => call.serverNames);

        next = next.map((part: Part) =>
            part?.type === "tool-approval-response" && typeof part.reason === "string" ? { ...part, reason: withoutNames(part.reason, serverNames) } : part,
        );
    }

    return JSON.stringify(next) === JSON.stringify(content) ? undefined : next;
};

/** A row the deleted person wrote. `content` is unset when nothing changed; `calls` are what results on other rows are found by. */
export const withoutOwnServerNames = (content: unknown, removed: RemovedNames): { calls: RemovedCalls; content: unknown[] | undefined } => {
    const calls: RemovedCalls = new Map();

    return { calls, content: rewrite(content, calls, removed, true) };
};

/** A row that answers their calls, whoever wrote it: an approved call's result is saved under the chat's owner. */
export const withoutOwnServerResults = (content: unknown, calls: RemovedCalls, removed: RemovedNames): unknown[] | undefined =>
    rewrite(content, calls, removed, false);

/**
 * The frozen messages of a snapshot link, whose tool calls say the runtime name and nothing about who made them or whether they
 * failed: every call under a removed name loses the name and its details, which can hold the server's address. Other details go
 * only when they say a removed runtime name or an answer that was replaced; those of a tool search or a secret also when they say a
 * server's. `undefined` when nothing changed.
 */
export const withoutSnapshotServerNames = (
    messages: ReadonlyArray<SnapshotMessage>,
    { failedTexts, serverNames, toolNames }: { failedTexts: ReadonlyArray<string>; serverNames: ReadonlyArray<string>; toolNames: ReadonlyArray<string> },
): SnapshotMessage[] | undefined => {
    const removed = new Set(toolNames);
    const isNaming = (toolName: string, details: string): boolean =>
        [...toolNames, ...failedTexts].some((said) => details.includes(said)) ||
        ((toolName === FIND_TOOLS || SECRET_SERVER_TOOLS.has(toolName)) && serverNames.some((name) => isMentioned(details, name)));
    let changed = false;

    const rewritePart = (part: SnapshotPart): SnapshotPart => {
        if (part.type !== "tool") {
            return part;
        }

        const isRemoved = removed.has(part.toolName);
        const details = `${part.input ?? ""} ${part.output ?? ""}`.trim();

        if (!isRemoved && (details === "" || !isNaming(part.toolName, details))) {
            return part;
        }

        changed = true;

        return { toolName: isRemoved ? removedRuntimeName(part.toolName) : part.toolName, type: "tool" };
    };

    const next = messages.map((message) => {
        return { ...message, parts: message.parts.map((part) => rewritePart(part)) };
    });

    return changed ? next : undefined;
};
