/**
 * Type and size checks on what the page or the device window sends, before it
 * reaches the addon. The Rust core validates the content (signatures, pairing
 * format, root folders); these checks keep a malformed or oversized value out
 * of the native boundary and give a clear error for it.
 */

import path from "node:path";

import { isProcessId } from "../acp/processes";
import type { HostAnswer } from "../acp/question";
import { QUESTION_LIMITS } from "../acp/question";
import { isWorktreeId } from "../acp/worktree";
import type { ResumeRequest } from "./checkpoint-resume";
import type { HostSpec } from "./types";
import type { Period } from "./usage/view";
import { PERIODS } from "./usage/view";

/** Matches the backend's per-call input cap with room for the envelope. */
const MAX_ENVELOPE_BYTES = 256 * 1024;
const MAX_SIGNATURE_LENGTH = 64;
const MAX_SETTINGS_BYTES = 256 * 1024;
const LINE_BREAK = /[\n\r]/u;
const PROMPT_ANSWERS = new Set(["always", "deny", "once"]);
/** A key passphrase is a line of text; OpenSSH reads no more than this much of one. */
const MAX_SECRET_LENGTH = 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const CONTROL_CHARACTER = /\p{Cc}/u;

const text = (value: unknown, name: string, max: number): string => {
    if (typeof value !== "string" || value.length === 0 || value.length > max) {
        throw new Error(`device: ${name} is invalid`);
    }

    return value;
};

export const readPairing = (value: unknown): { accountLabel: string; deviceId: string; secret: string } => {
    if (!isRecord(value)) {
        throw new Error("device: pairing is invalid");
    }

    return {
        // Passed through unchanged: the core rejects an over-long label, it does not cut it.
        accountLabel: typeof value.accountLabel === "string" && value.accountLabel.length <= 1000 ? value.accountLabel : "",
        deviceId: text(value.deviceId, "deviceId", 64),
        secret: text(value.secret, "secret", 64),
    };
};

const optionalText = (value: unknown, name: string, max: number): string | undefined => {
    if (["", null, undefined].includes(value as string | null | undefined)) {
        return undefined;
    }

    return text(value, name, max);
};

/**
 * Where to connect and how to log in. The Rust core validates the content (an address or user that could be read
 * as an ssh option, a key file that is not an absolute path); this keeps the wrong types and sizes out first.
 */
export const readHostSpec = (value: unknown): HostSpec => {
    if (!isRecord(value)) {
        throw new Error("device: server is invalid");
    }

    const port = value.port ?? 22;

    if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
        throw new Error("device: port is invalid");
    }

    const identityFile = optionalText(value.identityFile, "identityFile", 1000);
    const name = text(value.name, "name", 80);

    // The name is shown in approval prompts: a control character could rewrite what the user reads.
    if (CONTROL_CHARACTER.test(name)) {
        throw new Error("device: name is invalid");
    }

    return {
        address: text(value.address, "address", 253),
        name,
        port,
        user: text(value.user, "user", 32),
        ...identityFile !== undefined && { identityFile },
    };
};

/** A server and the secret the backend minted for it; the core stores the secret only after a local click. */
export const readHostPairing = (value: unknown): { deviceId: string; secret: string; spec: HostSpec } => {
    if (!isRecord(value)) {
        throw new Error("device: pairing is invalid");
    }

    return { deviceId: text(value.deviceId, "deviceId", 64), secret: text(value.secret, "secret", 64), spec: readHostSpec(value.spec) };
};

export const readDeviceId = (value: unknown): string => text(value, "deviceId", 64);

/** A path on a server: empty is its first shared folder. The server decides whether it is inside the shared folders. */
export const readServerPath = (value: unknown): string => {
    if (value === "") {
        return "";
    }

    return text(value, "path", 4096);
};

/** The longest folder path: a server root may be at most 1000 bytes (the core), so one limit serves both sides. */
const MAX_MACHINE_PATH_BYTES = 1000;
/** Whitespace and wildcards, and a leading `!` (negation); `!` elsewhere is a literal character, as in `build!legacy`. */
const ALIAS_FORBIDDEN = /[\s*?]/u;

/** Control, format (bidi overrides, zero-width) and line or paragraph separator characters: a native prompt would show another folder. */
const UNSAFE_PATH_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const NETWORK_OR_DEVICE_PATH = /^[\\/]{2}/u;

/**
 * A folder the add-project picker names: absolute, no control or format characters, at most 1000 bytes. `local` is this computer's rule for
 * "absolute" (drive letters on Windows); a server's paths are POSIX. An empty path is allowed only when `allowEmpty`.
 */
export const readMachinePath = (value: unknown, local: boolean, allowEmpty = false): string => {
    if (value === "" && allowEmpty) {
        return "";
    }

    const folder = text(value, "path", MAX_MACHINE_PATH_BYTES);

    if (UNSAFE_PATH_CHARACTER.test(folder) || Buffer.byteLength(folder) > MAX_MACHINE_PATH_BYTES) {
        throw new Error("device: path is invalid");
    }

    // On Windows `isAbsolute` also accepts UNC and device paths (`\\host\share`, `\\?\`), which name network or device targets,
    // and any mix of the two separators at the start (`\\`, `//`, `\/`, `/\`) starts one. On POSIX those are ordinary path characters.
    const networkOrDevice = local && path.sep === "\\" && NETWORK_OR_DEVICE_PATH.test(folder);

    if (networkOrDevice || !(local ? path.isAbsolute(folder) : folder.startsWith("/"))) {
        throw new Error("device: path must be absolute");
    }

    return folder;
};

/** The id of a machine; the main process then checks that it knows it. */
export const readMachineId = (value: unknown): string => text(value, "machineId", 64);

/** A `Host` alias of ~/.ssh/config; the main process then checks that the reader returned it. */
export const readSshAlias = (value: unknown): string => {
    const alias = text(value, "sshAlias", 253);

    if (alias.startsWith("!") || ALIAS_FORBIDDEN.test(alias) || CONTROL_CHARACTER.test(alias)) {
        throw new Error("device: sshAlias is invalid");
    }

    return alias;
};

/** The request object of a machine call: a record with a machine id, a path and, for a browse, a cursor. */
export const readMachineRequest = (value: unknown): Record<string, unknown> => {
    if (!isRecord(value)) {
        throw new Error("device: request is invalid");
    }

    return value;
};

/** The last name of the page before. */
export const readAfter = (value: unknown): string | undefined => optionalText(value, "after", 4096);

/** The device a manifest is for: this computer's when absent. */
export const readOptionalDeviceId = (value: unknown): string | undefined => value === undefined ? undefined : text(value, "deviceId", 64);

/** The `sudo` prompt a finger is asked for, and whether its chat may use the password again: only a plain `true` says so. */
export const readTouchIdAnswer = (id: unknown, keep: unknown): { id: number; keep: boolean } => {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
        throw new Error("device: prompt id is invalid");
    }

    return { id, keep: keep === true };
};

/** What was typed for a passphrase or `sudo` prompt, and whether it may be used again or saved for Touch ID: only a plain `true` says so. Never logged, never part of an error. */
export const readSecretAnswer = (id: unknown, secret: unknown, keep: unknown, save: unknown): { id: number; keep: boolean; save: boolean; secret: string } => {
    if (typeof secret !== "string" || secret.length === 0 || secret.length > MAX_SECRET_LENGTH || LINE_BREAK.test(secret)) {
        throw new Error("device: what was typed is invalid");
    }

    return { ...readTouchIdAnswer(id, keep), save: save === true, secret };
};

export const readSigned = (value: unknown): { envelope: string; signature: string } => {
    if (!isRecord(value)) {
        throw new Error("device: call is invalid");
    }

    const envelope = text(value.envelope, "envelope", MAX_ENVELOPE_BYTES);
    const signature = text(value.signature, "signature", MAX_SIGNATURE_LENGTH);

    return { envelope, signature };
};

export const readSettingsUpdate = (value: unknown): string => {
    if (!isRecord(value)) {
        throw new Error("device: settings update is invalid");
    }

    const json = JSON.stringify(value);

    if (Buffer.byteLength(json) > MAX_SETTINGS_BYTES) {
        throw new Error("device: settings update is too large");
    }

    return json;
};

export const readPromptAnswer = (id: unknown, answer: unknown): { answer: string; id: number } => {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
        throw new Error("device: prompt id is invalid");
    }

    if (typeof answer !== "string" || !PROMPT_ANSWERS.has(answer)) {
        throw new Error("device: answer is invalid");
    }

    return { answer, id };
};

const MAX_PROMPT_CHARS = 100_000;
const MAX_PATH_CHARS = 4096;

export const readAcpUpdate = (value: unknown): string => {
    if (!isRecord(value)) {
        throw new Error("device: agent update is invalid");
    }

    // Trusting a project has a channel of its own, with a native question in front.
    if (value.op === "trustProject") {
        throw new Error("device: a project is not trusted through an agent update");
    }

    // A variable's value is in here: nothing quotes it back in an error.
    const json = JSON.stringify(value);

    if (Buffer.byteLength(json) > MAX_SETTINGS_BYTES) {
        throw new Error("device: agent update is too large");
    }

    return json;
};

export const readAgentKey = (value: unknown): string => text(value, "agent", 40);

/** A sign-in method id the window names; main checks it against the agent's own list. */
export const readSignInMethodId = (value: unknown): string => text(value, "sign-in method", 120);

const FOLDER_ID = /^[0-9a-f]{16}$/u;

/** An approved folder's opaque id, as the core made it (16 hex digits). */
export const readFolderId = (value: unknown): string => {
    if (typeof value !== "string" || !FOLDER_ID.test(value)) {
        throw new Error("device: folder is invalid");
    }

    return value;
};

const RESTORE_ID = /^[0-9a-f]{16}$/u;

/** The window's request to finish or undo an interrupted restore: ids and one of three words, never a path. */
export const readCheckpointResume = (value: unknown): ResumeRequest => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("device: restore is invalid");
    }

    const { action, folderId, restoreId, worktreeId } = value as Record<string, unknown>;

    if (typeof restoreId !== "string" || !RESTORE_ID.test(restoreId) || (action !== "finish" && action !== "undo" && action !== "remove")) {
        throw new Error("device: restore is invalid");
    }

    return { action, folderId: readFolderId(folderId), restoreId, ...(worktreeId !== undefined && { worktreeId: readWorktreeId(worktreeId) }) };
};

/** A worktree's id: 8 lower-case hex digits. */
export const readWorktreeId = (value: unknown): string => {
    if (typeof value !== "string" || !isWorktreeId(value)) {
        throw new Error("device: worktree is invalid");
    }

    return value;
};

/** The time the development build's cleanup runs as of: epoch milliseconds, between 2020 and 2100. */
export const readCleanupClock = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < Date.UTC(2020, 0, 1) || value > Date.UTC(2100, 0, 1)) {
        throw new Error("device: time is invalid");
    }

    return value;
};

export const readSessionId = (value: unknown): string => text(value, "session", 64);

/** One of the modes a session's agent offers, by the agent's own id for it: whether it is one is the session's to say. */
export const readModeId = (value: unknown): string => text(value, "mode", 128);

/** A background process of Neore's own agent, as the agent named it in its list (`p1`): the window sends back only what it was given. */
export const readProcessHandle = (value: unknown): string => {
    if (!isProcessId(value)) {
        throw new Error("device: process is invalid");
    }

    return value;
};

/** The listed process a stop is for: the page sends back what the ports list gave it, and main re-checks it against the live table. */
export const readPortTarget = (pid: unknown, startedAt: unknown, name: unknown): { name: string; pid: number; startedAt: string } => {
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 2) {
        throw new Error("device: process is invalid");
    }

    return { name: text(name, "process name", 40), pid, startedAt: text(startedAt, "start time", 40) };
};

/** The server a preview is for: the process the ports list gave and its port. Never an address or a URL; the main process builds the address from the live row. */
export const readPreviewRequest = (
    pid: unknown,
    startedAt: unknown,
    name: unknown,
    port: unknown,
): { name: string; pid: number; port: number; startedAt: string } => {
    if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
        throw new Error("device: port is invalid");
    }

    return { ...readPortTarget(pid, startedAt, name), port };
};

/** The agent's own id for a saved session; it comes from the agent's list and goes back to the same agent. */
export const readNativeSessionId = (value: unknown): string => text(value, "saved session", 256);

export const readSessionTitle = (value: unknown): string | undefined => value === undefined || value === "" ? undefined : text(value, "title", 200);

export const readSearchQuery = (value: unknown): string => value === "" ? "" : text(value, "search", 100);

export const readAgentVersion = (value: unknown): string => text(value, "version", 40);

const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** A hook id from the approved file, and the sha-256 hex of the file the person was shown. */
export const readHookId = (value: unknown): string => text(value, "hook", 40);

export const readHooksHash = (value: unknown): string => {
    if (typeof value !== "string" || !SHA256_HEX.test(value)) {
        throw new Error("device: hooks file hash is invalid");
    }

    return value;
};

export const readSetupHash = (value: unknown): string => {
    if (typeof value !== "string" || !SHA256_HEX.test(value)) {
        throw new Error("device: setup script hash is invalid");
    }

    return value;
};

export const readFolder = (value: unknown): string => text(value, "folder", MAX_PATH_CHARS);

export const readPrompt = (value: unknown): string => text(value, "prompt", MAX_PROMPT_CHARS);

export const readRequestId = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new Error("device: request id is invalid");
    }

    return value;
};

export const readOptionId = (value: unknown): string => text(value, "option", 256);

/**
 * The answers the local window sends for a form question: a short list of `{ id, value }` of the shapes the core knows. What an answer may say is
 * the core's to judge against the question; this keeps wrong shapes and oversized values out of the call.
 */
export const readQuestionAnswers = (value: unknown): HostAnswer[] => {
    if (!Array.isArray(value) || value.length > QUESTION_LIMITS.fields) {
        throw new Error("device: answers are invalid");
    }

    return (value as unknown[]).map((entry) => {
        if (!isRecord(entry) || Object.keys(entry).some((key) => key !== "id" && key !== "value") || typeof entry.id !== "string" || entry.id.length > 3) {
            throw new Error("device: an answer is invalid");
        }

        const answer = entry.value;
        const fits =
            (typeof answer === "string" && answer.length <= QUESTION_LIMITS.textAnswer) ||
            typeof answer === "boolean" ||
            (typeof answer === "number" && Number.isFinite(answer)) ||
            (Array.isArray(answer) &&
                answer.length <= QUESTION_LIMITS.choices &&
                (answer as unknown[]).every((pick) => Number.isSafeInteger(pick) && (pick as number) >= 0));

        if (!fits) {
            throw new Error("device: an answer is invalid");
        }

        return { id: entry.id, value: answer as HostAnswer["value"] };
    });
};

export const readRequestIds = (value: unknown): number[] => {
    if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
        throw new Error("device: request ids are invalid");
    }

    return value.map((id) => readRequestId(id));
};

const SERVER_ID = /^job-[\da-f]{1,16}-\d{1,20}$/u;

/** Which of the servers in the background may go on, by their ids. One that is none is left out: the page may have heard of it from another run of the app. */
export const readServerIds = (value: unknown): string[] =>
    (Array.isArray(value) ? value : []).slice(0, 50).filter((id): id is string => typeof id === "string" && SERVER_ID.test(id));

/** What the page asks the computer to read: tool ids and a scope. The core refuses an id it does not know; this keeps wrong shapes out. */
export const readMcpImportRequest = (value: unknown): { scope: "project" | "user"; tools: string[] } => {
    if (!isRecord(value) || Object.keys(value).some((key) => key !== "scope" && key !== "tools")) {
        throw new Error("device: import request is invalid");
    }

    const { scope, tools } = value;

    if (scope !== "project" && scope !== "user") {
        throw new Error("device: import scope is invalid");
    }

    if (!Array.isArray(tools) || tools.length === 0 || tools.length > 5) {
        throw new Error("device: import tools are invalid");
    }

    return { scope, tools: tools.map((tool) => text(tool, "import tool", 16)) };
};

/** The window's tick: a review id and the ids of the rows it chose. */
export const readMcpImportTicks = (reviewId: unknown, ids: unknown): { ids: string[]; reviewId: string } => {
    if (!Array.isArray(ids) || ids.length > 6400) {
        throw new Error("device: ticked rows are invalid");
    }

    return { ids: ids.map((id) => text(id, "row", 64)), reviewId: text(reviewId, "review", 64) };
};

export const readMcpImportReviewId = (value: unknown): string => text(value, "review", 64);

export interface HostFilesInput {
    after?: string;
    limit?: number;
    op: "list" | "read" | "save" | "search";
    query?: string;
    rel?: string;
    ticket: { payload: string; signature: string };
}

const HOST_FILES_KEYS = new Set(["after", "limit", "op", "query", "rel", "ticket"]);
const MAX_TICKET_BYTES = 2048;
const MAX_FILE_PATH_BYTES = 1024;

/**
 * What the page asks for in the files view: a ticket the backend signed, an operation, and a RELATIVE path or a name query. There is no
 * field for a folder or a device; the core takes the folder from the session the ticket names. Sizes are checked here, content in Rust.
 */
export const readHostFilesRequest = (value: unknown): HostFilesInput => {
    if (!isRecord(value) || Object.keys(value).some((key) => !HOST_FILES_KEYS.has(key))) {
        throw new Error("device: files request is invalid");
    }

    const { after, limit, op, query, rel, ticket } = value;

    if (op !== "list" && op !== "read" && op !== "save" && op !== "search") {
        throw new Error("device: files operation is invalid");
    }

    if (!isRecord(ticket) || Object.keys(ticket).some((key) => key !== "payload" && key !== "signature")) {
        throw new Error("device: files ticket is invalid");
    }

    if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000)) {
        throw new Error("device: files limit is invalid");
    }

    return {
        ...(after !== undefined && { after: text(after, "files cursor", 1024) }),
        ...(limit !== undefined && { limit }),
        op,
        ...(query !== undefined && { query: text(query, "files query", 128) }),
        // The empty path is the folder's top, so it is allowed here; the core judges every other shape.
        ...(rel !== undefined && { rel: rel === "" ? "" : text(rel, "files path", MAX_FILE_PATH_BYTES) }),
        ticket: { payload: text(ticket.payload, "files ticket", MAX_TICKET_BYTES), signature: text(ticket.signature, "files ticket", MAX_SIGNATURE_LENGTH) },
    };
};

/** What the Diagnostics page asks for: the figures of now, or a period of the past. */
export const readUsageView = (value: unknown): Period | "now" => {
    const view = value === "now" ? value : PERIODS.find((period) => period === value);

    if (view === undefined) {
        throw new Error("device: that view of the figures does not exist");
    }

    return view;
};

/** A Stop on the Diagnostics page: of one session, or without one of all that ended ones left running. */
export const readUsageStop = (value: unknown): { force: boolean; sessionId?: string } => {
    const { force, sessionId } = (value ?? {}) as { force?: unknown; sessionId?: unknown };

    if (typeof force !== "boolean") {
        throw new TypeError("device: a stop says whether it is forced");
    }

    return { force, ...(sessionId !== undefined && { sessionId: readSessionId(sessionId) }) };
};
