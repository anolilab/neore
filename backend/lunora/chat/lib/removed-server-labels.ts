/**
 * Takes the names of a deleted person's own MCP servers out of their saved tool calls and the results of those: a name a person
 * chose ("anna-gmail") can say who they were. The call, its input, its result and the tool's own name stay.
 *
 * A server's name is in the runtime name (`mcp_<server>__<tool>`), which the clients parse when nothing else labels a call, so the
 * runtime name becomes one constant; in the stamped label (`lib/mcp-tool-labels.ts`; a paired computer's name is stamped the same
 * way); in the text of a failed call, which is ours or the transport's and can name the server or its address, so it is replaced; in
 * the list `findTools` answers; and in the input and result of the secret tools.
 *
 * A catalogue connector keeps its name: it is the same for everybody. Pure, and safe to repeat.
 */
import { REMOVED_SERVER_LABEL, REMOVED_SERVER_TOOL_NAME } from "@neore/ai/utils";

import { CONNECTOR_CATALOG } from "../../connectors/seed";
import { omit } from "../../lib/collections";
import { REQUEST_SECRET_TOOL_NAME, SET_MCP_SERVER_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import { mcpBaseToolName } from "./mcp-tool-name";
import type { SnapshotMessage } from "./snapshot-validators";
import { FIND_TOOLS } from "./tool-discovery";

/** A call that lost a name here, by its id: what its result, which can be another row, is found and cleaned by. */
export type RemovedCalls = Map<string, { serverNames: string[]; toolName: string }>;

export const REMOVED_CALL_ERROR = "The tool call failed.";

interface Part {
    input?: unknown;
    isError?: boolean;
    output?: { reason?: string; type?: string; value?: unknown };
    providerOptions?: Record<string, Record<string, unknown>>;
    result?: unknown;
    toolCallId?: unknown;
    toolName?: unknown;
    type?: unknown;
}

const CATALOGUE_NAMES: ReadonlySet<string> = new Set(CONNECTOR_CATALOG.map((connector) => connector.name));
const CATALOGUE_PREFIXES = CONNECTOR_CATALOG.map((connector) => mcpBaseToolName(connector.name, ""));
const SECRET_SERVER_TOOLS: ReadonlySet<string> = new Set([REQUEST_SECRET_TOOL_NAME, SET_MCP_SERVER_SECRET_TOOL_NAME]);
const RUNTIME_NAMES = /mcp_[\w-]+/gu;

/** A runtime name that says the name of a server the person chose. A tool of theirs with `__` in it counts as one: the two cannot be told apart. */
const isOwnRuntimeName = (name: string): boolean =>
    name.startsWith("mcp_") &&
    name.includes("__") &&
    name !== REMOVED_SERVER_TOOL_NAME &&
    CATALOGUE_PREFIXES.every((prefix) => !name.startsWith(prefix) || name.slice(prefix.length).includes("__"));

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

const withoutRuntimeNames = (text: string): string => text.replaceAll(RUNTIME_NAMES, (name) => (isOwnRuntimeName(name) ? REMOVED_SERVER_TOOL_NAME : name));

/** `text` without the person's runtime names, and without any spelling of the server names: "anna-gmail" is also "Anna Gmail" and "anna_gmail". */
export const withoutNames = (text: string, serverNames: ReadonlyArray<string>): string => {
    let result = withoutRuntimeNames(text);

    for (const name of serverNames) {
        const words = name.match(/[\p{L}\p{N}]+/gu);
        const mention = words ? new RegExp(String.raw`(?<![\p{L}\p{N}])${words.join(String.raw`[^\p{L}\p{N}]*`)}(?![\p{L}\p{N}])`, "giu") : undefined;

        if (mention) {
            result = result.replaceAll(mention, () => REMOVED_SERVER_LABEL);
        } else if (name.trim() !== "") {
            // A name of symbols alone has no words to match by.
            result = result.replaceAll(name, () => REMOVED_SERVER_LABEL);
        }
    }

    return result;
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

const rewriteCall = (part: Part, calls: RemovedCalls): Part => {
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

        calls.set(toolCallId, { serverNames: [...found], toolName });

        return { ...part, input: mapStrings(input, (text) => withoutNames(text, [...found])) };
    }

    const neore = part.providerOptions?.neore;

    // Rewritten on an earlier pass: all that can be left is a result saved since.
    if (neore?.mcpServerRemoved === true) {
        calls.set(toolCallId, { serverNames: [], toolName });

        return part;
    }

    const label = typeof neore?.mcpServerName === "string" ? neore.mcpServerName : undefined;
    const isOwn = isOwnRuntimeName(toolName);

    if (!isOwn && (label === undefined || CATALOGUE_NAMES.has(label))) {
        return part;
    }

    // An unlabelled call says its tool only in the runtime name, and only a single `__` says where the server's name ends.
    const [prefix = "", suffix, ...more] = toolName.split("__");
    const parsed = label === undefined && suffix && more.length === 0 ? { server: prefix.slice("mcp_".length), tool: suffix } : undefined;
    const serverNames = [label ?? parsed?.server].filter((name) => name !== undefined);
    const mcpToolName = neore?.mcpToolName ?? parsed?.tool;
    const approval = neore?.autoApproval as { reason?: unknown } | undefined;

    calls.set(toolCallId, { serverNames, toolName });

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
                ...(typeof mcpToolName === "string" && withoutNames(mcpToolName, serverNames) === mcpToolName && { mcpToolName }),
            },
        },
        toolName: toolName.startsWith("mcp_") ? REMOVED_SERVER_TOOL_NAME : toolName,
    };
};

const rewriteResult = (part: Part, calls: RemovedCalls, ownRow: boolean): Part => {
    if (typeof part.toolName !== "string") {
        return part;
    }

    const { toolName } = part;
    const call = typeof part.toolCallId === "string" ? calls.get(part.toolCallId) : undefined;
    // A call that lost its name earlier says its runtime name no more, while a result saved since still does.
    const isSameTool =
        call !== undefined &&
        (toolName === call.toolName || toolName === REMOVED_SERVER_TOOL_NAME || (call.toolName === REMOVED_SERVER_TOOL_NAME && isOwnRuntimeName(toolName)));
    const answers = isSameTool ? call : undefined;

    // On somebody else's row only the results of the person's calls are touched: their other results are about their own servers.
    if (!ownRow && answers === undefined) {
        return part;
    }

    if (toolName === FIND_TOOLS) {
        const listed = JSON.stringify(part.output ?? part.result ?? null).match(RUNTIME_NAMES) ?? [];

        return listed.every((name) => !isOwnRuntimeName(name)) ? part : { ...omit(part, ["result"]), output: { type: "text", value: REMOVED_SERVER_LABEL } };
    }

    const isRemovedServer = isOwnRuntimeName(toolName) || (answers !== undefined && !SECRET_SERVER_TOOLS.has(toolName));
    const serverNames = new Set(answers?.serverNames);
    let { input, output, result } = part;

    if (SECRET_SERVER_TOOLS.has(toolName)) {
        // A step's result repeats the input of its call.
        input = withoutServerKeys(input, serverNames);
        output = withoutServerKeys(output, serverNames) as Part["output"];
        result = withoutServerKeys(result, serverNames);
    }

    const scrub = (value: unknown): unknown => mapStrings(value, (text) => withoutNames(text, [...serverNames]));

    if (SECRET_SERVER_TOOLS.has(toolName)) {
        input = scrub(input);
    }

    if (output?.type === "error-text" || output?.type === "error-json" || part.isError === true) {
        output = isRemovedServer ? { type: "error-text", value: REMOVED_CALL_ERROR } : (scrub(output) as Part["output"]);

        if (result !== undefined) {
            result = isRemovedServer ? REMOVED_CALL_ERROR : scrub(result);
        }
    } else if (
        SECRET_SERVER_TOOLS.has(toolName) ||
        output?.type === "execution-denied" ||
        // A server's own error answer. What a successful call returned is the chat's content and stays as it came.
        (output?.value as { isError?: unknown } | undefined)?.isError === true
    ) {
        output = scrub(output) as Part["output"];
        result = scrub(result);
    }

    return {
        ...part,
        ...(input !== undefined && { input }),
        ...(output !== undefined && { output }),
        ...(result !== undefined && { result }),
        toolName: isRemovedServer && toolName.startsWith("mcp_") ? REMOVED_SERVER_TOOL_NAME : toolName,
    };
};

const rewrite = (content: unknown, calls: RemovedCalls, ownRow: boolean): unknown[] | undefined => {
    if (!Array.isArray(content)) {
        return undefined;
    }

    let changed = false;

    const next = content.map((part: Part) => {
        let rewritten = part;

        if (part?.type === "tool-result") {
            rewritten = rewriteResult(part, calls, ownRow);
        } else if (part?.type === "tool-call" && ownRow) {
            rewritten = rewriteCall(part, calls);
        }

        changed ||= rewritten !== part && JSON.stringify(rewritten) !== JSON.stringify(part);

        return rewritten;
    });

    return changed ? next : undefined;
};

/** A row the deleted person wrote. `content` is unset when nothing changed; `calls` are what results on other rows are found by. */
export const withoutOwnServerNames = (content: unknown): { calls: RemovedCalls; content: unknown[] | undefined } => {
    const calls: RemovedCalls = new Map();

    return { calls, content: rewrite(content, calls, true) };
};

/** A row that answers their calls, whoever wrote it: an approved call's result is saved under the chat's owner. */
export const withoutOwnServerResults = (content: unknown, calls: RemovedCalls): unknown[] | undefined => rewrite(content, calls, false);

/**
 * The frozen messages of a snapshot link, whose tool calls say the runtime name and nothing about who made them: every call under a
 * removed name loses it, and its details lose the server's. `undefined` when nothing changed.
 */
export const withoutSnapshotServerNames = (
    messages: ReadonlyArray<SnapshotMessage>,
    { serverNames, toolNames }: { serverNames: ReadonlyArray<string>; toolNames: ReadonlyArray<string> },
): SnapshotMessage[] | undefined => {
    const removed = new Set(toolNames);
    let changed = false;

    const next = messages.map((message) => {
        return {
            ...message,
            parts: message.parts.map((part) => {
                if (part.type !== "tool" || !(removed.has(part.toolName) || part.toolName === FIND_TOOLS || SECRET_SERVER_TOOLS.has(part.toolName))) {
                    return part;
                }

                const rewritten = {
                    ...part,
                    ...(part.input !== undefined && { input: withoutNames(part.input, serverNames) }),
                    ...(part.output !== undefined && { output: withoutNames(part.output, serverNames) }),
                    toolName: removed.has(part.toolName) ? REMOVED_SERVER_TOOL_NAME : part.toolName,
                };

                changed ||= JSON.stringify(rewritten) !== JSON.stringify(part);

                return rewritten;
            }),
        };
    });

    return changed ? next : undefined;
};
