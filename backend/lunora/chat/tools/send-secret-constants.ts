/**
 * The `sendSecret` tool's name, limits and types (`send-secret.ts`), apart from the tool itself so the store, the procedures and the
 * web card can import them without loading the agent client.
 */
export const SEND_SECRET_TOOL_NAME = "sendSecret";

export const SENT_SECRET_LABEL_MAX = 120;

export const SENT_SECRET_NOTE_MAX = 300;

export const SENT_SECRET_PATH_MAX = 1000;

/** The largest value handed over: a key file, a certificate chain, a kubeconfig. */
export const SENT_SECRET_MAX_BYTES = 64 * 1024;

/** How long the person can read it. Fixed, so nobody has to wonder. */
export const SENT_SECRET_TTL_MS = 24 * 60 * 60 * 1000;

/** The most secrets one person has waiting at a time. */
export const SENT_SECRETS_MAX = 50;

export interface SendSecretInput {
    file: string;
    label: string;
    note?: string;
}

/** Why a file could not be handed over. */
export type SentSecretProblem = "empty" | "exposed" | "missing" | "not_a_file" | "not_owner" | "not_text" | "output_folder" | "too_large" | "too_many";

export const SENT_SECRET_PROBLEMS: Record<SentSecretProblem, string> = {
    empty: "The file is empty, so nothing was sent.",
    exposed: "The label or the note holds the secret itself, so it is in the chat now and nothing was sent. Tell the user it was exposed, and make a new one.",
    missing: "There is no such file in the sandbox. Write the secret to a file first, then send that file.",
    not_a_file: "That is not a regular file. Send the file itself, not a folder or a link.",
    not_owner: "Only a reply the owner of this chat started can hand over a secret. Do not print the value.",
    not_text: "The file is not UTF-8 text. Encode it first, for example with base64, and say so in the note.",
    output_folder:
        "A file in the output folder is attached to the chat, so it is no place for a secret. Write it somewhere else, for example under /tmp, delete the one in the output folder, and use a new secret: this one is in the chat.",
    too_large: "The file is over 64 KB. Send only the secret.",
    too_many: "The person already has too many secrets waiting. They can delete some on their cards, or wait until those expire.",
};

/** What the model reads, and all that the chat keeps: never the value, nor its length. */
export type SendSecretOutput = { expiresAt: number; id: string; status: "sent" } | { message: string; status: "not_sent" };

/** `error.data.code` when the value is gone: expired, deleted, or unreadable. */
export const SENT_SECRET_GONE = "SENT_SECRET_GONE";
