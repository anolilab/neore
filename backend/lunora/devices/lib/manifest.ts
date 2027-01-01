/**
 * Validates the tool list of a VERIFIED device manifest. The signature proves
 * the device's Rust core produced it; this bounds what even a well-signed
 * manifest can put in front of the model (names, sizes, a schema the provider
 * will accept).
 */
import type { Infer } from "lunorash/server";

import type { UnattendedSwitch, vAcpOffer, vDeviceManifestTool } from "../validators";
import { ACP_TOOLS, isSettingsTool, MAX_MANIFEST_DESCRIPTION_CHARS, MAX_MANIFEST_OFFERS, MAX_MANIFEST_SCHEMA_BYTES, MAX_MANIFEST_TOOLS } from "./constants";
import { utf8Length } from "./signing";
import { cutText } from "../../lib/cut-text";

export type DeviceManifestTool = Infer<typeof vDeviceManifestTool>;
export type AcpOffer = Infer<typeof vAcpOffer>;

/** Tool names the device may advertise: `fs_read`, `shell_run`, `mcp__<server>__<tool>`. */
export const DEVICE_TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/u;

const KINDS: ReadonlySet<string> = new Set(["browser", "fs", "mcp", "shell", "simulator"]);

const SWITCH_ID = /^[\da-f]{1,64}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const parseManifestTools = (value: unknown): DeviceManifestTool[] | null => {
    if (!Array.isArray(value) || value.length > MAX_MANIFEST_TOOLS) {
        return null;
    }

    const seen = new Set<string>();
    const tools: DeviceManifestTool[] = [];

    for (const entry of value as unknown[]) {
        if (!isRecord(entry)) {
            return null;
        }

        const { description, inputSchema, kind, name, readOnly } = entry;

        // The coding-agent call names are the backend's own (`acp-call.ts`), which it sends and the computer never offers: a device
        // tool by one of them would be given an `acp_*` call's budget and claim window and reach the model as a device tool. The whole
        // `acp_` prefix is reserved, so a command added later can never already be a device tool's name.
        if (typeof name !== "string" || !DEVICE_TOOL_NAME.test(name) || seen.has(name) || ACP_TOOLS.includes(name) || name.startsWith("acp_")) {
            return null;
        }

        if (typeof kind !== "string" || !KINDS.has(kind) || typeof readOnly !== "boolean" || typeof description !== "string") {
            return null;
        }

        if (!isRecord(inputSchema) || inputSchema.type !== "object" || utf8Length(JSON.stringify(inputSchema)) > MAX_MANIFEST_SCHEMA_BYTES) {
            return null;
        }

        seen.add(name);

        // The tools that read the person's own files are started only from the settings (`../global-instructions.ts`, `../computer-skills.ts`), whose
        // prompt tells the person the agent did not ask. Offered to a chat, the agent could read those files under that wording.
        // Dropped, not refused like an `acp_` name: they are real tools of the computer, only never a chat's.
        if (isSettingsTool(name)) {
            continue;
        }

        tools.push({
            description: cutText(description, MAX_MANIFEST_DESCRIPTION_CHARS),
            inputSchema,
            kind: kind as DeviceManifestTool["kind"],
            name,
            readOnly,
        });
    }

    return tools;
};

/** A keyed hash as the computer's core lets one through (`keyed_hash_ok` in `device-core/src/acp_handoff.rs`). */
const REPO_KEY = /^[\da-f]{32}$/u;

const OFFER_FIELD_LIMITS = { agentKey: 128, agentLabel: 200, folderId: 128, folderLabel: 200 } as const;

/**
 * The coding-agent pairs a verified manifest offers. A manifest without the field is one from a shell that
 * predates coding agents and offers none; a malformed list is refused whole, like a malformed tool list. Fields
 * are bounded here and a pair appears once, so the list the web shows is the list Rust would accept.
 */
export const parseAcpOffers = (value: unknown): AcpOffer[] | null => {
    if (value === undefined) {
        return [];
    }

    if (!Array.isArray(value) || value.length > MAX_MANIFEST_OFFERS) {
        return null;
    }

    const seen = new Set<string>();
    const offers: AcpOffer[] = [];

    for (const entry of value as unknown[]) {
        if (!isRecord(entry)) {
            return null;
        }

        const offer = {} as Record<keyof typeof OFFER_FIELD_LIMITS, string>;

        for (const [field, limit] of Object.entries(OFFER_FIELD_LIMITS)) {
            const text = entry[field];

            if (typeof text !== "string" || text.length === 0) {
                return null;
            }

            // An id is refused when too long (the pair could not be matched); a label is only shown, so a long folder
            // name is cut instead of costing the computer every later manifest.
            if (text.length > limit && !field.endsWith("Label")) {
                return null;
            }

            offer[field as keyof typeof OFFER_FIELD_LIMITS] = text.slice(0, limit);
        }

        const key = `${offer.agentKey}\n${offer.folderId}`;

        if (!seen.has(key)) {
            seen.add(key);
            offers.push(offer);
        }
    }

    return offers;
};

/**
 * What a verified manifest says of the folders of its offers besides their labels: the keyed hash that stands for a folder's repository, whether its
 * worktrees switch is on, and how many more worktrees it takes (only for a folder whose switch is on). Read only for the offers that were taken. A hash of another shape is dropped, never stored: whatever else it is could name something.
 */
export const parseFolderFacts = (
    value: unknown,
    offers: ReadonlyArray<AcpOffer>,
): { folderRepoKeys: { folderId: string; key: string }[]; worktreeFolders: string[]; worktreesLeft: { folderId: string; left: number }[] } => {
    const entries = Array.isArray(value) ? (value as unknown[]).filter((entry) => isRecord(entry)) : [];
    const folderRepoKeys: { folderId: string; key: string }[] = [];
    const worktreeFolders: string[] = [];
    const worktreesLeft: { folderId: string; left: number }[] = [];
    const folderIds = new Set(offers.map((offer) => offer.folderId));

    for (const folderId of folderIds) {
        const reported = entries.filter((entry) => entry.folderId === folderId);
        const key = reported.find((entry) => typeof entry.repoKey === "string" && REPO_KEY.test(entry.repoKey))?.repoKey;

        if (typeof key === "string") {
            folderRepoKeys.push({ folderId, key });
        }

        if (reported.some((entry) => entry.worktrees === true)) {
            worktreeFolders.push(folderId);

            const left = reported.find((entry) => Number.isSafeInteger(entry.worktreesLeft) && (entry.worktreesLeft as number) >= 0)?.worktreesLeft;

            if (typeof left === "number") {
                worktreesLeft.push({ folderId, left });
            }
        }
    }

    return { folderRepoKeys, worktreeFolders, worktreesLeft };
};

/** The id of a switch-on, as the computer makes one: anything but a short id is read as off. */
export const parseSwitchId = (value: unknown): string | undefined => (typeof value === "string" && SWITCH_ID.test(value) ? value : undefined);

/** The agents a verified manifest says may be started while nobody is there (`unattended`): only those it offers too, each once. Anything else is read as off. */
export const parseUnattended = (value: unknown, offers: ReadonlyArray<AcpOffer>): UnattendedSwitch[] => {
    const entries = Array.isArray(value) ? (value as unknown[]).filter((entry) => isRecord(entry)) : [];

    return offers.flatMap(({ agentKey, folderId }) => {
        const entry = entries.find((reported) => reported.agentKey === agentKey && reported.folderId === folderId);
        const [switchId, othersSwitchId] = [parseSwitchId(entry?.switchId), parseSwitchId(entry?.othersSwitchId)];

        return switchId === undefined ? [] : [{ agentKey, folderId, switchId, ...(othersSwitchId !== undefined && { othersSwitchId }) }];
    });
};

/**
 * The folders whose files view the computer's signed manifest reports on (`filesFolders`, ids only). An absent field is `undefined` (a build
 * that predates it, which clears a stored list); a malformed one is none, never a view switched on: this list is the only thing that lets
 * a ticket be signed, so it is read strictly and a bad entry drops the whole list instead of a part of it.
 */
export const parseFilesFolders = (value: unknown): string[] | undefined => {
    if (value === undefined) {
        return undefined;
    }

    if (!Array.isArray(value) || value.length > MAX_MANIFEST_OFFERS) {
        return [];
    }

    const ids = new Set<string>();

    for (const id of value as unknown[]) {
        if (typeof id !== "string" || id.length === 0 || id.length > OFFER_FIELD_LIMITS.folderId) {
            return [];
        }

        ids.add(id);
    }

    return [...ids];
};
