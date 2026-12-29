import { concealsText, inputTexts, markUnseen } from "@neore/ai/utils";

/**
 * Whether the arguments of a call hold a hidden character nothing explains: the strings of the call, judged by what each is
 * (`@neore/ai/utils`, the one rule the card, the desktop window and the core share). Such a call is approved by a person, once, and by
 * nothing else: no remembered answer and no quick check. `toolName` says whether the call's `content` is a file's (a file write) or words.
 * Arguments nested too deep to read count as hiding text.
 */
export const inputHidesText = (input: unknown, toolName?: string): boolean =>
    inputTexts(input, toolName).some(({ kind, text, tooDeep }) => tooDeep === true || markUnseen(text, { kind }).hasAlarm);

/**
 * The narrower rule a call that would run unasked is held to (`applyToolPermissions`, the app proxy): a character that hides or reorders
 * what a person reads (`concealsText`), or arguments nested too deep to read. A soft hyphen, a direction mark by right-to-left letters,
 * a line separator, a control character or a lone carriage return does not stop such a call; the card still shows and warns for them.
 */
export const inputConcealsText = (input: unknown, toolName?: string): boolean =>
    inputTexts(input, toolName).some(({ kind, text, tooDeep }) => tooDeep === true || concealsText(text, { kind }));
