/** The slash commands of the message line, and the help. */

export const COMMANDS = {
    copy: "copy the last answer to your clipboard",
    effort: "choose how much the model reasons",
    help: "show this help",
    mode: "choose the mode (default, or plan: change nothing)",
    model: "choose the model",
    new: "start a new session",
    processes: "list the agent's background processes, and stop one",
    quit: "leave",
    sessions: "list this folder's saved sessions, and open one",
} as const;

export type CommandName = keyof typeof COMMANDS;

const ALIASES: Record<string, CommandName> = { exit: "quit", ps: "processes", resume: "sessions" };

export type Written = { argument: string; kind: "command"; name: CommandName } | { kind: "message" } | { kind: "unknown" };

const COMMAND = /^\/([a-z]+)$/u;
const SPACE = /\s/u;

const isCommand = (word: string): word is CommandName => Object.hasOwn(COMMANDS, word);

/** What was written: a command, a message, or something that looks like a command and is none (so a slip is not sent to the model). */
export const readCommand = (text: string): Written => {
    if (!text.startsWith("/")) {
        return { kind: "message" };
    }

    const [first = ""] = text.split(SPACE, 1);
    const word = COMMAND.exec(first)?.[1] ?? "";
    const alias = Object.hasOwn(ALIASES, word) ? ALIASES[word] : undefined;
    const name = isCommand(word) ? word : alias;

    return name === undefined ? { kind: "unknown" } : { argument: text.slice(first.length).trim(), kind: "command", name };
};

/** The one command that starts with what was typed, for Tab. */
export const completeCommand = (text: string): string | undefined => {
    const matches = text.startsWith("/") ? Object.keys(COMMANDS).filter((name) => name.startsWith(text.slice(1))) : [];

    return matches.length === 1 ? `/${matches[0] ?? ""}` : undefined;
};

export const HELP = [
    "Commands:",
    ...Object.entries(COMMANDS).map(([name, does]) => `  /${name}: ${does}`),
    "",
    "Keys:",
    "  Enter: send (while the agent works, the message waits its turn)",
    "  Alt-Enter or Ctrl-J: a new line",
    "  Up, Down: earlier messages, or the message that waits",
    "  PageUp, PageDown, Shift-Up, Shift-Down: read back",
    "  Ctrl-End: go to the end",
    "  Ctrl-O: show or fold what tools printed",
    "  Ctrl-C: cancel the turn; again: stop the agent and leave",
    "  Ctrl-D: leave, when the message is empty",
    "  Ctrl-Z: suspend (the agent goes on); fg comes back",
    "  Ctrl-L: draw the screen again",
    "",
    "A permission request takes the whole screen: read it to its end, then Ctrl-Y allows it once, Ctrl-N declines.",
    "",
    "The first two characters of a row say whose words follow, and nothing the agent writes can change them:",
    "  > you, | the agent, : a tool, ~ thinking and the agent's log, * Neore",
    "",
    "A message that starts with a space is not kept in the history. For a screen reader, or a terminal this does not suit: neore code --plain",
].join("\n");
