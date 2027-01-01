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

import { withoutHostCheck } from "../acp/lib/reply-check-read";
import { withoutHostSteps } from "../acp/lib/reply-steps";
import { withoutRunPrivate } from "../chat/lib/media-run-stamp";
import { withholdPrivateToolPartFromReader } from "../chat/lib/private-tool-results";
import { withoutConnectorStates } from "./connector-state-shape";
import { GATEWAY_COST_METADATA_KEY } from "./message-cost";
import { anonymousSkillId } from "./org-reader-thread";

/** Metadata without the gateway's cost entry, without the account id of whoever started a media run (`neoreMedia.runBy`) and without the references it used (`neoreMedia.referenceIds`); the rest as it was. */
const withoutGatewayCost = (metadata: unknown): unknown => {
    if (metadata === null || typeof metadata !== "object") {
        return metadata;
    }

    const kept = omit(withoutRunPrivate(metadata) as Record<string, unknown>, [GATEWAY_COST_METADATA_KEY]);

    // A provider's own entry may name the endpoint the owner ran it on (`fal.endpoint`); the rest of it, what renders the media, stays.
    return Object.fromEntries(
        Object.entries(kept).map(([provider, entry]) => [
            provider,
            entry !== null && typeof entry === "object" && !Array.isArray(entry) && "endpoint" in entry
                ? omit(entry as Record<string, unknown>, ["endpoint"])
                : entry,
        ]),
    );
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
        ? content.map((part: unknown) => {
              const shown =
                  part !== null && typeof part === "object" && "providerOptions" in part ? omit(part as Record<string, unknown>, ["providerOptions"]) : part;

              // A private-chat-only tool's call and result (memory, past chats) are the owner's, not the chat's: redacted as a save would.
              return withholdPrivateToolPartFromReader(shown);
          })
        : content;

/** A stored message row: no author id, provider configuration, token usage or injected memories, and no gateway cost entry. */
export const orgReaderMessageRow = <T extends { providerMetadata?: unknown }>(row: T): T => {
    const stripped: Record<string, unknown> = omit(row as Record<string, unknown>, ["providerOptions", "retrievedMemories", "usage", "userId"]);

    if (typeof stripped["speakerSkillId"] === "string") {
        stripped["speakerSkillId"] = anonymousSkillId(stripped["speakerSkillId"]);
    }

    const message = stripped["message"] as { content?: unknown } | null | undefined;

    if (message && typeof message === "object" && Array.isArray(message.content)) {
        stripped["message"] = { ...omit(message as Record<string, unknown>, ["providerOptions"]), content: contentWithoutProviderOptions(message.content) };
    }

    if (stripped["providerMetadata"] !== undefined) {
        // The owner's sign-in state is theirs: a reader of the shared chat gets neither the note nor its card.
        // So are the commands their coding agent ran as checks, and how many steps its turns took.
        stripped["providerMetadata"] = withoutHostSteps(withoutHostCheck(withoutConnectorStates(withoutGatewayCost(stripped["providerMetadata"]))));
    }

    return stripped as T;
};

/**
 * Stored message rows with a private-chat-only tool's calls and results withheld, BEFORE they become UI messages: the conversion then
 * derives nothing (an error text, an approval reason) from what was withheld, and a result that was already a safe refusal, such as
 * `memory_off`, keeps its own reason. Only the tool parts change; the rest of each row is `orgReaderUiMessage`'s to project later.
 */
export const orgReaderRowsBeforeUi = <T extends { message?: unknown }>(rows: ReadonlyArray<T>): T[] =>
    rows.map((row) => {
        const message = row.message as { content?: unknown } | null | undefined;

        return message && typeof message === "object" && Array.isArray(message.content)
            ? { ...row, message: { ...message, content: message.content.map((part: unknown) => withholdPrivateToolPartFromReader(part)) } }
            : row;
    });

/** A row of a reply in progress: what follows it, not who asked for it or how the model was configured. */
export const orgReaderStreamRow = <T extends object>(row: T): T => omit(row as Record<string, unknown>, ["providerOptions", "userId"]) as T;

/** A message as the chat view renders it: no author id, usage, cost or memory count, and no gateway cost entry on its parts. */
export const orgReaderUiMessage = <T extends object>(message: T): T => {
    const stripped = omit(message as Record<string, unknown>, [
        "connectorStates",
        "cost",
        "hostCheck",
        "hostSteps",
        "mediaRun",
        "memoryUsage",
        "usage",
        "userId",
    ]);
    const { parts } = stripped;

    if (typeof stripped["speakerSkillId"] === "string") {
        stripped["speakerSkillId"] = anonymousSkillId(stripped["speakerSkillId"]);
    }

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
export const orgReaderStreamBody = <T extends { speaker?: { skillId: string }; toolProgress?: { serverName: string }[] }>(body: T): T => {
    const shown =
        body.toolProgress === undefined
            ? body
            : {
                  ...body,
                  toolProgress: body.toolProgress.map((entry) => {
                      return { ...entry, serverName: "" };
                  }),
              };

    return shown.speaker === undefined ? shown : { ...shown, speaker: { ...shown.speaker, skillId: anonymousSkillId(shown.speaker.skillId) } };
};

/** A canvas document or one of its versions: no author id. */
export const orgReaderDocument = <T extends object>(row: T): T => omit(row as Record<string, unknown>, ["userId"]) as T;

/** An attachment row: where it sits in the owner's vault and who owns it stays with the owner. */
export const orgReaderAttachment = <T extends object>(row: T): T =>
    omit(row as Record<string, unknown>, ["folderId", "organizationId", "projectId", "tags", "userId"]) as T;

export { anonymousSkillId, orgReaderThread } from "./org-reader-thread";
