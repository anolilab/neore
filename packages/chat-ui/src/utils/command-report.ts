/**
 * The report of a command that ended on the person's computer and woke the chat (`backend/lunora/devices/wake.ts`): a
 * text part of a user row carrying `providerMetadata.neore.commandOutput`, which nobody typed. The chat shows it as a row of
 * its own, never as the person's words.
 */

export interface PartLike {
    providerMetadata?: unknown;
    text?: unknown;
    type: string;
}

export const isCommandReport = (part: PartLike): boolean =>
    part.type === "text" && (part.providerMetadata as { neore?: { commandOutput?: unknown } } | undefined)?.neore?.commandOutput === true;

export const isCommandReportMessage = ({ parts }: { parts: ReadonlyArray<PartLike> }): boolean => parts.some((part) => isCommandReport(part));

export { readCommandReport } from "@neore/ai/utils/command-report-text";
