/** A tool call's title read as the command it ran (`work-checkpoint.ts`, `reply-check.ts`). */
import { viewText } from "../../chat/lib/sensitive-terms";

/** The desktop cuts a tool call's title here, so a title this long may have lost the part that says what else it ran. */
export const TITLE_CUT_AT = 500;

const BACKTICKED = /^`([\s\S]*)`$/;

/** The command a tool call's title holds, without the backticks an agent may wrap it in. */
export const commandOf = (title: string): string => viewText(title).trim().replace(BACKTICKED, "$1").trim();
