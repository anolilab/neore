/**
 * What an organization reader is sent of a chat that was shared with their whole organization (`via: "organization"`).
 *
 * The share gives them the chat's CONTENT, not its owner's configuration, account or spending: every procedure that admits
 * `via: "organization"` returns its rows through one of the functions here, and `resolveThreadReadAccess` hands such a reader
 * the projected thread row, so no caller sees the raw one. Owners and grantees are never projected.
 *
 * Each function takes a row and returns a copy without the listed fields; the stored row is untouched. A row type that is
 * returned to an organization reader and has no function here is a leak: add one, and a row to `org-reader-projection.test.ts`.
 */
import { omit } from "../lib/collections";

import { GATEWAY_COST_METADATA_KEY } from "./message-cost";

/**
 * Owner configuration on the thread row. The owner's `userId` stays: the web app reads a thread without one as "send this viewer to
 * the public page". The title, mode, model, dates and branch state the chat view renders stay too.
 */
const THREAD_OWNER_KEYS = [
    "activeAgent",
    "botId",
    "capOrganizationId",
    "category",
    "createdBy",
    "customSystemPrompt",
    "dictationLanguage",
    "enabledFeatures",
    "externalThreadId",
    "lastViewedAt",
    "messengerConnectionId",
    "orgShareId",
    "orgSharedWith",
    "organizationId",
    "permissionMode",
    "pinnedAt",
    "projectId",
    "publicAccessToken",
    "reasoningEffort",
    "runner",
    "snoozeChosenAt",
    "snoozedUntil",
    "source",
    "tagIds",
    "tags",
    "teamId",
    "workerPolicy",
] as const;

export const orgReaderThread = <T extends object>(thread: T): T => omit(thread as Record<string, unknown>, [...THREAD_OWNER_KEYS]) as T;

/** Metadata without the gateway's cost entry; the rest as it was. */
const withoutGatewayCost = (metadata: unknown): unknown => {
    if (metadata === null || typeof metadata !== "object" || !(GATEWAY_COST_METADATA_KEY in metadata)) {
        return metadata;
    }

    return omit(metadata as Record<string, unknown>, [GATEWAY_COST_METADATA_KEY]);
};

/** A call's metadata without the cost entry and without `neore`, where the owner's connector and tool names are stamped. */
const withoutOwnerEntries = (metadata: unknown): unknown => {
    const rest = withoutGatewayCost(metadata);

    if (rest === null || typeof rest !== "object" || !("neore" in rest)) {
        return rest;
    }

    const kept = omit(rest as Record<string, unknown>, ["neore"]);

    return Object.keys(kept).length > 0 ? kept : undefined;
};

/** Message content with the provider options of every part left off: they are the owner's provider settings and connector labels. */
const contentWithoutProviderOptions = (content: unknown): unknown =>
    Array.isArray(content)
        ? content.map((part: unknown) =>
              part !== null && typeof part === "object" && "providerOptions" in part ? omit(part as Record<string, unknown>, ["providerOptions"]) : part,
          )
        : content;

/** A stored message row: no author id, provider configuration, token usage or injected memories, and no gateway cost entry. */
export const orgReaderMessageRow = <T extends { providerMetadata?: unknown }>(row: T): T => {
    const stripped: Record<string, unknown> = omit(row as Record<string, unknown>, ["providerOptions", "retrievedMemories", "usage", "userId"]);
    const message = stripped["message"] as { content?: unknown } | null | undefined;

    if (message && typeof message === "object" && Array.isArray(message.content)) {
        stripped["message"] = { ...omit(message as Record<string, unknown>, ["providerOptions"]), content: contentWithoutProviderOptions(message.content) };
    }

    if (stripped["providerMetadata"] !== undefined) {
        stripped["providerMetadata"] = withoutGatewayCost(stripped["providerMetadata"]);
    }

    return stripped as T;
};

/** A row of a reply in progress: what follows it, not who asked for it or how the model was configured. */
export const orgReaderStreamRow = <T extends object>(row: T): T => omit(row as Record<string, unknown>, ["providerOptions", "userId"]) as T;

/** A message as the chat view renders it: no author id, usage, cost or memory count, and no gateway cost entry on its parts. */
export const orgReaderUiMessage = <T extends object>(message: T): T => {
    const stripped = omit(message as Record<string, unknown>, ["cost", "memoryUsage", "usage", "userId"]);
    const { parts } = stripped;

    if (!Array.isArray(parts)) {
        return stripped as T;
    }

    return {
        ...stripped,
        parts: parts.map((part: Record<string, unknown>) => {
            const shown = part.providerMetadata === undefined ? part : { ...part, providerMetadata: withoutGatewayCost(part.providerMetadata) };

            // `callProviderMetadata` is built from the call's provider options and the row's metadata: the `neore` entry is the owner's
            // connector and tool names, and the cost is what the gateway charged. Nothing else the row's metadata carried is dropped.
            return shown.callProviderMetadata === undefined ? shown : { ...shown, callProviderMetadata: withoutOwnerEntries(shown.callProviderMetadata) };
        }),
    } as T;
};

/** A stream delta: its parts, which may carry a step's finish metadata, without the gateway cost entry. */
export const orgReaderDelta = <T extends { parts: unknown[] }>(delta: T): T => {
    return {
        ...delta,
        parts: delta.parts.map((part) =>
            part !== null && typeof part === "object" && "providerMetadata" in part
                ? { ...part, providerMetadata: withoutGatewayCost((part as { providerMetadata: unknown }).providerMetadata) }
                : part,
        ),
    };
};

/** A running reply's body: the tool calls in progress keep their name and progress, not the owner's connector (MCP server) name. */
export const orgReaderStreamBody = <T extends { toolProgress?: { serverName: string }[] }>(body: T): T =>
    body.toolProgress === undefined
        ? body
        : {
              ...body,
              toolProgress: body.toolProgress.map((entry) => {
                  return { ...entry, serverName: "" };
              }),
          };

/** A canvas document or one of its versions: no author id. */
export const orgReaderDocument = <T extends object>(row: T): T => omit(row as Record<string, unknown>, ["userId"]) as T;

/** An attachment row: where it sits in the owner's vault and who owns it stays with the owner. */
export const orgReaderAttachment = <T extends object>(row: T): T =>
    omit(row as Record<string, unknown>, ["folderId", "organizationId", "projectId", "tags", "userId"]) as T;
