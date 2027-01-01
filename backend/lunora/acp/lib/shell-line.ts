/**
 * A command line read into its commands and their words, only as far as can be told for certain. Anything else a shell would act on (a variable, a
 * substitution, a subshell, a redirection to a file, a heredoc or here-string, a comment, an escape) marks the line `opaque`: its words are then a best
 * guess at what it names, never proof of what ran.
 */

export interface ShellLine {
    /** The words of each command, quotes removed; none without words. */
    commands: string[][];
    opaque: boolean;
    /** What stands between the commands, in order. */
    operators: string[];
}

/** A redirection that writes no file: onto the other stream, or into `/dev/null`. */
const HARMLESS_REDIRECT = /[12]?>&[12]|[12&]?>>?[ \t]*\/dev\/null(?![^\s;&|])/y;
const OPERATOR = /&&|\|\||[\n;&|]/y;
const ARROWS = /<+/y;
const HEREDOC_WORD = /<<-?[ \t]*\\?["']?([\w.-]+)["']?/y;
/** In double quotes the shell still acts on these. */
const ACTIVE_IN_QUOTES = /[$`\\]/;
const BRACKETS = new Set(["(", ")", "{", "}"]);
const NOT_UNDERSTOOD = new Set(["$", ">", "\\", "`", ...BRACKETS]);
const BLANKS = new Set([" ", "\t", "\r"]);

const matchAt = (pattern: RegExp, line: string, at: number): RegExpExecArray | null => {
    pattern.lastIndex = at;

    return pattern.exec(line);
};

/** Where the quote at `at` closes, or the end of the line. */
const closingQuote = (line: string, at: number): number => {
    const quote = line[at];
    let end = at + 1;

    while (end < line.length && line[end] !== quote) {
        end += quote === '"' && line[end] === "\\" ? 2 : 1;
    }

    return Math.min(end, line.length);
};

const endOfLine = (line: string, at: number): number => {
    const end = line.indexOf("\n", at);

    return end === -1 ? line.length : end;
};

/** Past the bodies of the heredocs a line opened: their text is a file's, not commands. */
const afterHeredocs = (line: string, from: number, closing: string[]): number => {
    let at = from;

    if (closing.length === 0) {
        return at;
    }

    while (closing.length > 0 && at < line.length) {
        const end = endOfLine(line, at);

        if (line.slice(at, end).trim() === closing[0]) {
            closing.shift();
        }

        at = end + 1;
    }

    return at;
};

export const readShellLine = (line: string): ShellLine => {
    const commands: string[][] = [[]];
    const operators: string[] = [];
    const closing: string[] = [];
    let opaque = false;
    let word: string | undefined;
    let at = 0;

    const endWord = (): void => {
        if (word === undefined) {
            return;
        }

        commands.at(-1)?.push(word);
        word = undefined;
    };

    while (at < line.length) {
        const char = line[at] as string;
        const redirect = word === undefined || char === ">" ? matchAt(HARMLESS_REDIRECT, line, at) : null;
        const operator = redirect ? null : matchAt(OPERATOR, line, at);

        if (redirect) {
            endWord();
            at += redirect[0].length;
        } else if (operator) {
            endWord();
            operators.push(operator[0]);
            commands.push([]);
            at += operator[0].length;

            if (operator[0] === "\n") {
                at = afterHeredocs(line, at, closing);
            }
        } else if (char === "'" || char === '"') {
            const end = closingQuote(line, at);
            const quoted = line.slice(at + 1, end);

            opaque ||= end === line.length || (char === '"' && ACTIVE_IN_QUOTES.test(quoted));
            word = (word ?? "") + quoted;
            at = end + 1;
        } else if (BLANKS.has(char)) {
            endWord();
            at += 1;
        } else if (char === "#" && word === undefined) {
            opaque = true;
            at = endOfLine(line, at);
        } else if (char === "<") {
            const arrows = matchAt(ARROWS, line, at)?.[0].length ?? 1;
            const heredoc = arrows === 2 ? matchAt(HEREDOC_WORD, line, at) : null;

            opaque = true;
            endWord();

            if (heredoc) {
                closing.push(heredoc[1] as string);
            }

            at += heredoc ? heredoc[0].length : arrows;
        } else {
            opaque ||= NOT_UNDERSTOOD.has(char);

            if (BRACKETS.has(char)) {
                endWord();
            } else {
                word = (word ?? "") + char;
            }

            at += 1;
        }
    }

    endWord();

    return { commands: commands.filter((words) => words.length > 0), opaque, operators };
};
