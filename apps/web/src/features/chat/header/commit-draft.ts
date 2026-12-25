import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/** The bounds the backend and the computer keep (`acp/lib/commit-input.ts`): a request over them is refused there. */
export const COMMIT_MESSAGE_MAX = 4096;
export const PULL_REQUEST_TITLE_MAX = 256;
export const PULL_REQUEST_BODY_MAX = 20_000;
export const COMMIT_PATHS_MAX = 200;
const COMMIT_PATH_BYTES_MAX = 512;
/** The signed call carries the paths, the message and the folder id in 32 KiB of json: the paths get this much of it. */
const COMMIT_PATHS_JSON_BYTES_MAX = 20_000;
const encoder = new TextEncoder();

/** A control character other than tab, line feed and carriage return, or a lone surrogate: the backend's own rule (`acp/lib/commit-input.ts`). */
const CONTROL_IN_MESSAGE = /(?![\t\n\r])[\p{Cc}\p{Cs}]/u;

/** Whether the computer takes the commit message: within the size in UTF-8 bytes (not the UTF-16 units `maxLength` counts) and with no refused character. */
export const commitMessageFits = (message: string): boolean => encoder.encode(message).length <= COMMIT_MESSAGE_MAX && !CONTROL_IN_MESSAGE.test(message);

/** A control character, a lone surrogate, a colon or a backslash: what the backend refuses in a path (`acp/lib/commit-input.ts`). */
const FORBIDDEN_IN_PATH = /[\p{Cc}\p{Cs}\\:]/u;

/** Whether the computer takes a path (`device-core/src/acp_commit.rs#paths`): one it refuses would fail the whole commit. */
const isCommitPath = (path: string): boolean =>
    path !== "" &&
    encoder.encode(path).length <= COMMIT_PATH_BYTES_MAX &&
    !path.startsWith("/") &&
    !path.startsWith("-") &&
    !FORBIDDEN_IN_PATH.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

export interface CommitDraft {
    /** The pull request's description. */
    body: string;
    /** The commit message. */
    commit: string;
    /** The pull request's title. */
    title: string;
}

interface DraftMessage {
    hostChanges?: { files: ReadonlyArray<{ path: string }> };
    parts?: ReadonlyArray<{ text?: string; type: string }>;
    role: string;
}

/** The files the chat's turns changed that the computer will take, once each in the order they first appeared, at most the number one commit may name. */
export const changedPathsOf = (messages: ReadonlyArray<DraftMessage>): string[] => {
    const seen = new Set<string>();
    let jsonBytes = 2;

    for (const message of messages) {
        if (message.role !== "assistant") {
            continue;
        }

        const files = message.hostChanges?.files ?? [];

        for (const file of files) {
            const size = encoder.encode(JSON.stringify(file.path)).length + 1;

            if (!seen.has(file.path) && isCommitPath(file.path) && jsonBytes + size <= COMMIT_PATHS_JSON_BYTES_MAX) {
                seen.add(file.path);
                jsonBytes += size;
            }
        }
    }

    return [...seen].slice(0, COMMIT_PATHS_MAX);
};

/**
 * The prompt that asks the chat's agent for the TEXT of a commit and a pull request, and nothing else: it must not run git itself, since
 * the app commits and pushes the files after the person has read the text. The reply is read back by {@link parseDraft}.
 */
export const buildDraftPrompt = (i18n: Pick<I18n, "_">, requestNoun: string): string =>
    i18n._(
        msg`Write the text for a commit and a ${requestNoun} for the changes you made in this chat. Do not run git, do not commit and do not push: I will do that after I have read your text.
Reply with ONE fenced json block and nothing after it, in exactly this shape:
\`\`\`json
{ "commit": "...", "title": "...", "body": "..." }
\`\`\`
"commit" is the commit message: a short subject in the imperative, a blank line, then why the change was made. "title" is a short ${requestNoun} title. "body" is the ${requestNoun} description in Markdown: what changed, why, and how it was tested. Describe only the changes this chat made.`,
    );

const textOf = (message: DraftMessage): string =>
    (message.parts ?? [])
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n");

const JSON_FENCE = /```json/gu;
/** The text fields show a carriage return as a line break, so what is shown is what is kept. */
const CARRIAGE_RETURNS = /\r\n?/gu;
/** The title field is one line: a line break in the agent's title becomes a space, so what is reviewed is what is sent. */
const LINE_BREAKS = /[\n\r\u{2028}\u{2029}]+/gu;
/** A reply with more fences than this is not a draft: each opening is tried against each closing, so the work is bounded. */
const FENCES_TRIED_MAX = 20;

const isPlain = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && value.length <= max;

/** The json object at the start of a fenced block: it ends at a closing fence that leaves valid json, so a fence inside a string is not the end. */
const jsonBefore = (part: string): Record<string, unknown> | undefined => {
    let end = part.indexOf("```");

    for (let tried = 0; end !== -1 && tried < FENCES_TRIED_MAX; tried += 1) {
        try {
            const value: unknown = JSON.parse(part.slice(0, end));

            // `null`, a number or a list is valid json and no draft.
            return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
        } catch {
            end = part.indexOf("```", end + 1);
        }
    }

    return undefined;
};

/** The commit and pull request text in an agent's reply: its last fenced json block of the exact shape, or `undefined`. */
export const parseDraft = (text: string): CommitDraft | undefined => {
    // Each opening fence in turn, the last first: a description may hold a ```json fence of its own, which is then tried as an opening too.
    const openings = [...text.matchAll(JSON_FENCE)].map((match) => match.index + match[0].length).slice(-FENCES_TRIED_MAX);

    for (const opening of openings.toReversed()) {
        const value = jsonBefore(text.slice(opening));

        if (
            value !== undefined &&
            isPlain(value.commit, COMMIT_MESSAGE_MAX) &&
            commitMessageFits(value.commit) &&
            isPlain(value.title, PULL_REQUEST_TITLE_MAX) &&
            typeof value.body === "string" &&
            value.body.length <= PULL_REQUEST_BODY_MAX
        ) {
            return {
                body: value.body.replaceAll(CARRIAGE_RETURNS, "\n").trim(),
                commit: value.commit.replaceAll(CARRIAGE_RETURNS, "\n").trimEnd(),
                title: value.title.replaceAll(LINE_BREAKS, " ").trim(),
            };
        }
    }

    return undefined;
};

/** The draft in the newest assistant reply that has one. */
export const lastDraftOf = (messages: ReadonlyArray<DraftMessage>): CommitDraft | undefined => {
    for (const message of messages.toReversed()) {
        const draft = message.role === "assistant" ? parseDraft(textOf(message)) : undefined;

        if (draft) {
            return draft;
        }
    }

    return undefined;
};
