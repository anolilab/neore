/**
 * Send Secret tool: the agent hands the person a credential it made or fetched in its sandbox (a generated password, a new API key)
 * on a card in the chat, so the value is never part of the conversation. It names a FILE, never the value: a value in the tool call
 * would already be in the model's context and in the saved message. The server reads the file, encrypts it and deletes it
 * (`sandbox-node.ts:sendSecretFile`); the person reads it on the card for 24 hours (`chat/sent-secrets.ts`).
 *
 * Off unless `AGENT_SENDS_SECRETS` is set, and never in a headless run (`person-tools.ts`): nobody is there to be handed anything.
 */
import z from "zod/v4";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { AGENT_SENDS_SECRETS } from "../../env";
import type { SendSecretInput, SendSecretOutput } from "./send-secret-constants";
import { SENT_SECRET_LABEL_MAX, SENT_SECRET_PROBLEMS, SENT_SECRET_NOTE_MAX, SENT_SECRET_PATH_MAX } from "./send-secret-constants";

const refusal = (message: string): SendSecretOutput => {
    return { message, status: "not_sent" };
};

const sendSecretTool = createTool<SendSecretInput, SendSecretOutput, ToolContext>({
    description: `Hand the user a secret you made or fetched in the sandbox (a generated password, a new API key, a private key) without putting it in the chat.
Never print a secret, never repeat one in your reply and never pass one as an argument. Have the command write it straight to a file and send the file, e.g. openssl rand -base64 24 > /tmp/db-password, then sendSecret with file "/tmp/db-password".
The user reads it on a card for 24 hours. The file is deleted from the sandbox once it is sent, so use it first if you still need it. You get only a receipt; the value cannot be read back.
- file: the file in the sandbox that holds the secret and nothing else, up to 64 KB of text. Not in the output folder: files there are attached to the chat.
- label: what it is, e.g. "Password of the staging database".
- note: optional line on where it belongs.`,
    execute: async (context, input, options) => {
        const { runTurn, startedBy, threadId, userId } = context;

        if (!AGENT_SENDS_SECRETS) {
            return refusal("Sending a secret is not available here. Tell the user where the file is instead; do not print the value.");
        }

        if (!userId || !threadId) {
            return refusal("Sign in to be handed a secret.");
        }

        // The card can only be opened by the chat's owner, so a turn someone else started would hand its secret to the wrong person.
        // A run that does not record who is behind it (a group turn, an old snapshot) counts as someone else's.
        if (runTurn?.impersonated !== false || startedBy !== userId) {
            return refusal(SENT_SECRET_PROBLEMS.not_owner);
        }

        return await context.runAction(internal.chat.tools.sandbox_node.sendSecretFile, {
            label: input.label,
            ...(input.note !== undefined && { note: input.note }),
            path: input.file,
            threadId: threadId as Id<"threads">,
            toolCallId: options.toolCallId,
            userId,
        });
    },
    inputSchema: z
        .object({
            file: z.string().min(1).max(SENT_SECRET_PATH_MAX).meta({ description: "Path of the file in the sandbox" }),
            label: z.string().min(1).max(SENT_SECRET_LABEL_MAX).meta({ description: "What the secret is; shown in the chat, so never the value" }),
            note: z.string().min(1).max(SENT_SECRET_NOTE_MAX).optional().meta({ description: "One line for the user; shown in the chat, so never the value" }),
        })
        .strict(),
    title: "Send Secret",
});

export type { SendSecretInput, SendSecretOutput } from "./send-secret-constants";

export default sendSecretTool;
