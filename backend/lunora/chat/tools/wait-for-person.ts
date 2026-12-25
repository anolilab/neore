/**
 * `waitForPerson`: a command the agent left running on a paired computer waits for something only the person can do. It marks the chat
 * "Input needed" while the reply goes on (or after it ended), and alerts the owner once per wait. Which chats may be marked, and until
 * when, is decided by the write (`devices/person-wait.ts`).
 */
import z from "zod/v4";

import { internal } from "../../_generated/internal";
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import toonEncodeOutput from "./toon-encode";

const MESSAGES = {
    done: "The chat no longer says that it needs the person.",
    marked: "The chat now says that it needs the person, and they were told. Say in your reply what they have to do, then read the command's output until it goes on.",
    no_command: "No command of this chat runs in the background, so there is nothing for the person to do. If you need an answer from them, ask in your reply.",
    not_allowed: "Not available in this chat.",
} as const;

export const waitForPersonTool = createTool<{ waiting: boolean }, object, ToolContext>({
    description: `Tell the person that a command you left running in the background on their computer waits for them: a sign-in page it opened, a code to enter, a prompt on their screen. Their chat then says "Input needed" and they get an alert. Call it with waiting true once you see it in the command's output, and with waiting false as soon as the command goes on. Not for a question you can ask in your reply, and not for a command that is only slow.`,
    execute: async (context, { waiting }) => {
        const { runTurn, startedBy, threadId, userId } = context;

        // Only the owner's own turn: nobody else's, an admin acting as them included, sends the owner an alert.
        if (!userId || !threadId || runTurn?.impersonated === true || (startedBy !== undefined && startedBy !== userId)) {
            return { message: MESSAGES.not_allowed, status: "not_allowed" };
        }

        const { status } = await context.runMutation(internal.devices.person_wait.setPersonWait, { threadId, userId, waiting });

        return { message: MESSAGES[status], status };
    },
    inputSchema: z.object({ waiting: z.boolean().meta({ description: "true: the command waits for the person. false: it goes on." }) }).strict(),
    title: "Wait for You",
    toModelOutput: (_context, { output }) => toonEncodeOutput(output),
});
