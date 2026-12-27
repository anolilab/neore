import { inputTexts, markUnseen } from "@neore/ai/utils";

/**
 * Whether the arguments of a call hold a hidden character nothing explains: the strings of the call, judged by what each is
 * (`@neore/ai/utils`, the one rule the card, the desktop window and the core share). Such a call is approved by a person, once, and by
 * nothing else: no remembered answer and no quick check. `toolName` says whether the call's `content` is a file's (a file write) or words.
 */
export const inputHidesText = (input: unknown, toolName?: string): boolean =>
    inputTexts(input, toolName).some(({ kind, text }) => markUnseen(text, { kind }).hasAlarm);
