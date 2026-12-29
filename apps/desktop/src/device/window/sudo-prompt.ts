import type { Prompt } from "../types";

type SudoBody = Extract<Prompt["body"], { kind: "sudo" }>;

/** About as much as the window shows without scrolling. */
const LONG_COMMAND = 600;

/** What a person decides on: everything about the command first, and the command last, since a long one is what goes out of view. */
export const sudoDetail = ({ command, edits, folder, shell }: Pick<SudoBody, "command" | "edits" | "folder" | "shell">): string =>
    [
        `Folder: ${folder}`,
        ...shell === null ? [] : [`Shell: ${shell}`],
        ...edits ? ["The agent chooses the editor, so it decides what is written to these files."] : [],
        ...folder.length + command.length > LONG_COMMAND ? ["This is a long command. Read it to its end, just above the password."] : [],
        "",
        command,
    ].join("\n");
