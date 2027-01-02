/**
 * The report of a command that ended on the person's computer and woke the chat (`backend/lunora/devices/wake.ts`): a
 * text part of a user row carrying `providerMetadata.neore.commandOutput`, which nobody typed. The chat shows it as a row of
 * its own, never as the person's words.
 */

interface PartLike {
    providerMetadata?: unknown;
    text?: unknown;
    type: string;
}

export const isCommandReport = (part: PartLike): boolean =>
    part.type === "text" && (part.providerMetadata as { neore?: { commandOutput?: unknown } } | undefined)?.neore?.commandOutput === true;

export const isCommandReportMessage = ({ parts }: { parts: ReadonlyArray<PartLike> }): boolean => parts.some((part) => isCommandReport(part));

/** The JSON string a line ends in, `undefined` when it ends in none. */
const quoted = (line: string | undefined): string | undefined => {
    try {
        const value: unknown = JSON.parse(line?.slice(line.indexOf(": ") + 2) ?? "");

        return typeof value === "string" ? value : undefined;
    } catch {
        return undefined;
    }
};

/** The command and its output, decoded from the report's quoted lines. Display only, as plain text. */
export const readCommandReport = (text: string): { command: string; output: string } => {
    const lines = text.split("\n");

    return {
        command: quoted(lines.find((line) => line.startsWith("Command: "))) ?? "",
        output: quoted(lines.find((line) => line.startsWith("Output"))) ?? "",
    };
};
