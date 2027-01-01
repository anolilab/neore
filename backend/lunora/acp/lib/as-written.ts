/**
 * Whose words a prompt holds, so that the computer has the agent take text of others as it is written: no name in it calls a command, an agent or a file, which some agents
 * take for the person's own word wherever they stand (`apps/desktop/src/acp/as-written.ts`, `docs/agents/acp-key-chats.md`). A prompt with an origin says so by that alone.
 *
 * Only text the client says the person typed is the person's. Anything else may hold words of others: what a message box was filled with is not always marked.
 */
import { beginsWithCommand } from "@neore/ai/utils";

import { hasNotTypedMarks, type NotTypedMarks } from "../../lib/not-typed-text";

/** `command`: the person's own command, with text behind it that may be somebody else's. */
type Words = "command" | "others" | "own";

export const wordsOf = ({
    isImpersonated,
    isTyped,
    marks,
    taintedBy,
    takesOver,
    text,
}: {
    /** An admin acts as the person. */
    isImpersonated: boolean;
    /** The client says that the person typed or pasted all of it, or it is such a prompt sent again as it was. */
    isTyped: boolean;
    marks: NotTypedMarks;
    /** What the sender said the text carries. Not what the session has held since. */
    taintedBy: ReadonlyArray<unknown> | undefined;
    /** The prompt brings an earlier conversation along. */
    takesOver: boolean;
    text: string;
}): Words => {
    if (isImpersonated || takesOver || (taintedBy?.length ?? 0) > 0 || hasNotTypedMarks(marks)) {
        return "others";
    }

    if (isTyped) {
        return "own";
    }

    // A command picked from the agent's list stays one: a box whose text began with somebody else's is marked.
    return beginsWithCommand(text) ? "command" : "others";
};
