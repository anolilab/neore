/**
 * What a reviewed chat snapshot holds and how it is built (`chat/snapshots.ts`).
 *
 * The public share page's allow-list (`public-thread.ts`) decides what may leave: text and web sources stay, reasoning and data parts go,
 * a tool call is its NAME. Three things differ because a snapshot is FROZEN into a row for weeks:
 *  - a file is never kept, whoever made it: it becomes a placeholder with no URL (a signed URL would expire in the row, and the file
 *    belongs to its owner's storage);
 *  - every string is passed through `redactSecrets`, the tool details and source titles and URLs included;
 *  - a tool call carries its (redacted, bounded) input and output only when the owner asked for tool details.
 */
import { sha256Hex } from "../../lib/crypto";
import { containsSecret, REDACTED, redactSecrets } from "../../lib/secret-redaction";
import { STORAGE_REF_PREFIX } from "../../lib/storage-ref";
import { isCommandOutputPart, isStoredAttachmentText } from "./attached-text";
import { MEDIA_GENERATING_MARKERS } from "./media-run-stamp";
import { appendPart, getToolName, isSafeUrl, isShownMessage, optionalString, publicSpeakerName } from "./public-thread";
import type { PublicThreadSourceMessage } from "./public-thread";
import type { SnapshotMessage, SnapshotPart } from "./snapshot-validators";
import { cutText } from "../../lib/cut-text";

/** The most stored rows of a chat's active path a snapshot reads (a reply that ran tools spans several rows). A longer chat is refused, never cut. */
export const SNAPSHOT_MAX_ROWS = 300;

/** The most messages a snapshot shows. */
export const SNAPSHOT_MAX_MESSAGES = 300;

/**
 * The most UTF-8 bytes of the stored messages as JSON, tool details included. Well under a row's 2 MB and the 1 MiB RPC body that
 * carries the preview to the owner; a longer chat is refused, never cut.
 */
export const SNAPSHOT_MAX_BYTES = 700_000;

/** The most characters of one tool input or output a snapshot keeps; the rest is cut and says so. */
export const SNAPSHOT_TOOL_FIELD_CHARS = 4000;

/**
 * Live (unexpired) snapshots one person owns, one chat holds, and one person made (an admin grantee's links on other people's chats
 * count against the maker, `chat/lib/snapshot-slots.ts`). The per-chat cap is also what keeps ending a chat's links in few jobs: each job removes one
 * batch (`snapshot-store.ts`), sized to stay under the Worker's 50 `.global()` statements, and schedules the next while links remain.
 */
export const SNAPSHOT_MAX_PER_OWNER = 50;
export const SNAPSHOT_MAX_PER_MAKER = 50;
export const SNAPSHOT_MAX_PER_THREAD = 10;

/** Keys whose value is a credential whatever it looks like. */
const SECRET_KEY = /authori[sz]ation|api[-_]?key|bearer|cookie|passw(?:or)?d|secret|token|credential/iu;

/** The most array items or object keys of a tool input or output a snapshot keeps. */
const TOOL_FIELD_ITEMS = 100;

const TRUNCATED = "… [cut]";

/** What stands for a tool result's image, audio or stored file: a snapshot freezes none of them, whatever form the tool gave it. */
const MEDIA_HIDDEN = "[media hidden]";

/** Fields of the known tool-result shapes that hold media: the browser's screenshot, an MCP resource's blob (`agent/tool-output-media.ts`). */
const MEDIA_KEYS = new Set(["blob", "screenshot", "screenshotUrl"]);

/** An MCP content item or a code-tool result of one of these types carries its media in `data`, `value` or `url`. */
const MEDIA_ITEM_TYPES = new Set(["audio", "image"]);
const MEDIA_ITEM_FIELDS = new Set(["data", "url", "value"]);

const DATA_URL = /^data:/iu;

const isMediaString = (text: string): boolean => text.startsWith(STORAGE_REF_PREFIX) || DATA_URL.test(text);

const encoder = new TextEncoder();

export const utf8Bytes = (text: string): number => encoder.encode(text).length;

/** `value` with every string redacted and every credential-named key blanked, as JSON text bounded to {@link SNAPSHOT_TOOL_FIELD_CHARS}. */
const redactedJson = (value: unknown): string | undefined => {
    if (value === undefined) {
        return undefined;
    }

    // Set when an array or object had more than TOOL_FIELD_ITEMS entries: the text can then be short and still be incomplete.
    let isCutByCount = false;
    const keep = <T>(items: T[]): T[] => {
        isCutByCount ||= items.length > TOOL_FIELD_ITEMS;

        return items.slice(0, TOOL_FIELD_ITEMS);
    };

    const clean = (node: unknown, depth: number): unknown => {
        if (typeof node === "string") {
            return isMediaString(node) ? MEDIA_HIDDEN : redactSecrets(node);
        }

        // A JSON null is an empty value, not a withheld one.
        if (node === null) {
            return null;
        }

        if (typeof node !== "object" || depth > 8) {
            return typeof node === "object" ? REDACTED : node;
        }

        if (Array.isArray(node)) {
            return keep(node).map((item) => clean(item, depth + 1));
        }

        const { type } = node as Record<string, unknown>;
        const isMediaItem = typeof type === "string" && MEDIA_ITEM_TYPES.has(type);
        const hidesMedia = (key: string, item: unknown): boolean =>
            typeof item === "string" && item.length > 0 && (MEDIA_KEYS.has(key) || (isMediaItem && MEDIA_ITEM_FIELDS.has(key)));

        // A key can be a credential too (`{ "<api key>": … }`): it is redacted like a value.
        const cleanItem = (key: string, item: unknown): unknown => {
            if (SECRET_KEY.test(key)) {
                return REDACTED;
            }

            return hidesMedia(key, item) ? MEDIA_HIDDEN : clean(item, depth + 1);
        };

        // Two keys can redact to the same placeholder: each keeps its own entry under a numbered one, never under its original key.
        const names = new Set<string>();

        return Object.fromEntries(
            keep(Object.entries(node)).map(([key, item]) => {
                const base = redactSecrets(key);
                let name = base;
                let copy = 2;

                while (names.has(name)) {
                    name = `${base} (${String(copy)})`;
                    copy += 1;
                }

                names.add(name);

                return [name, cleanItem(key, item)];
            }),
        );
    };

    const text = JSON.stringify(clean(value, 0)) ?? "";

    return isCutByCount || text.length > SNAPSHOT_TOOL_FIELD_CHARS ? `${cutText(text, SNAPSHOT_TOOL_FIELD_CHARS)}${TRUNCATED}` : text;
};

/** A captured page's text part carries its marker as the UI part's `providerMetadata` (`createUserUIMessage`). */
const hasPageContextMarker = (part: Record<string, unknown>): boolean => {
    const metadata = part.providerMetadata as { neore?: { pageContext?: unknown } } | undefined;

    return Boolean(metadata?.neore?.pageContext);
};

const toolDetails = (part: Record<string, unknown>): { input?: string; output?: string } => {
    const input = redactedJson(part.input);
    const output = redactedJson(part.output);

    return { ...(input !== undefined && { input }), ...(output !== undefined && { output }) };
};

const projectPart = (raw: unknown, role: "assistant" | "user", includeToolDetails: boolean): SnapshotPart | undefined => {
    if (!raw || typeof raw !== "object") {
        return undefined;
    }

    const part = raw as Record<string, unknown>;

    switch (part.type) {
        case "file": {
            const mediaType = optionalString(part.mediaType);

            return { ...(mediaType !== undefined && { mediaType: redactSecrets(mediaType) }), type: "attachment" };
        }
        case "source-url": {
            // A web source is a public page, but its address may carry a token in its query: one that does is not kept.
            if (!isSafeUrl(part.url) || containsSecret(part.url)) {
                return undefined;
            }

            const title = optionalString(part.title);

            return { ...(title !== undefined && { title: redactSecrets(title) }), type: "source-url", url: part.url };
        }
        case "text": {
            const text = typeof part.text === "string" ? part.text : "";

            // A command's report is a computer's output: left out as a tool's output is, and no owner's words.
            if (isCommandOutputPart(part) || text.trim().length === 0 || MEDIA_GENERATING_MARKERS.has(text.trim())) {
                return undefined;
            }

            // A document's extracted text and a captured page ride in the user's message as plain text: a file is never frozen, whatever form it takes.
            // Only a complete stored label counts: a typed line that merely opens like one is the person's own text.
            if (role === "user" && (isStoredAttachmentText(text) || hasPageContextMarker(part))) {
                return { type: "attachment" };
            }

            return { text: redactSecrets(text), type: "text" };
        }
        default: {
            const toolName = getToolName(part);

            // The name is a display label frozen into the row, so it is redacted like every other string (the call itself is untouched).
            return toolName
                ? { toolName: redactSecrets(toolName), type: "tool", ...(includeToolDetails && role === "assistant" && toolDetails(part)) }
                : undefined;
        }
    }
};

/**
 * The snapshot's messages from a chat's UI messages (oldest first): role, text, sources, placeholders and tool calls only, with
 * positional ids and no owner id, key or metadata.
 */
export const buildSnapshotMessages = (messages: ReadonlyArray<PublicThreadSourceMessage>, includeToolDetails: boolean): SnapshotMessage[] => {
    const result: SnapshotMessage[] = [];

    for (const message of messages) {
        if (!isShownMessage(message)) {
            continue;
        }

        const role = message.role as "assistant" | "user";
        const parts: SnapshotPart[] = [];

        for (const raw of message.parts) {
            const part = projectPart(raw, role, includeToolDetails);

            if (!part) {
                continue;
            }

            // Without details, one chip per run of the same tool, as the live page shows it.
            appendPart(parts, part, !includeToolDetails);
        }

        if (parts.length === 0) {
            continue;
        }

        const speakerName = publicSpeakerName(message);

        result.push({
            createdAt: message._creationTime,
            id: `m${String(result.length)}`,
            parts,
            role,
            ...(speakerName && { speakerName: redactSecrets(speakerName) }),
        });
    }

    return result;
};

/** The serialized size of the stored messages, which is what the byte cap and the digest are over. */
export const snapshotBytes = (messages: ReadonlyArray<SnapshotMessage>): number => utf8Bytes(JSON.stringify(messages));

/**
 * SHA-256 of the stored messages, the title and the chat's organization, hex: what the owner reviewed is what is stored, or the create
 * refuses. The organization is in it because an "organization" link is stored for the chat's organization at create time, so a chat moved
 * to another one after the review must be reviewed again, not published to the new one.
 */
export const snapshotDigest = async (
    messages: ReadonlyArray<SnapshotMessage>,
    title: string | undefined,
    organizationId: string | undefined,
): Promise<string> => await sha256Hex(JSON.stringify({ messages, organizationId: organizationId ?? null, title: title ?? null }));

/** The title as stored: redacted, like every other string of the snapshot. */
export const snapshotTitle = (title: unknown): string | undefined => (typeof title === "string" && title.length > 0 ? redactSecrets(title) : undefined);
