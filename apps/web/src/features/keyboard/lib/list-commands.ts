const LIST_COMMANDS: ReadonlySet<string> = new Set(["listNext", "listNextFixed", "listPrevious", "listPreviousFixed"]);

/** Whether a command, or a row of the shortcuts sheet, is one of the keys that move through an open menu or list (`list-keys.ts`). */
export const isListCommand = (command: string): boolean => LIST_COMMANDS.has(command);
