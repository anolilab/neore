/**
 * Whether a prompt holds text the person did not write, so that the computer has the agent take it as it is written: no name in it calls a command, an agent or a file, which
 * some agents take for the person's own word wherever they stand (`apps/desktop/src/acp/as-written.ts`, `docs/agents/acp-key-chats.md`). A prompt with an origin says so by
 * that alone. Text that is all the person's keeps what a name in it does.
 */
import { beginsWithCommand } from "@neore/ai/utils";

import { hasNotTypedMarks, type NotTypedMarks } from "../../lib/not-typed-text";

/** A quote (`>`) or a fenced block at the start of a line: how a message box puts in a message, lines of a file or of a diff, and what a Git host said (`fix-prompts.ts`). */
const QUOTE = /^ {0,3}(?:>|`{3})/mu;

export const isAsWritten = ({
    isImpersonated,
    isTyped,
    marks,
    taintedBy,
    takesOver,
    text,
}: {
    /** An admin acts as the person. */
    isImpersonated: boolean;
    /** The client says that the person typed or pasted all of it. */
    isTyped: boolean;
    marks: NotTypedMarks;
    /** What the sender said the text carries. Not what the session has held since. */
    taintedBy: ReadonlyArray<unknown> | undefined;
    /** The prompt brings an earlier conversation along. */
    takesOver: boolean;
    text: string;
}): boolean =>
    isImpersonated ||
    takesOver ||
    (taintedBy?.length ?? 0) > 0 ||
    hasNotTypedMarks(marks) ||
    // A command the person picked stays one, whatever they quote behind it.
    (!isTyped && !beginsWithCommand(text) && QUOTE.test(text));
