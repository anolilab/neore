import type { Share, SlowTime, UsageNow, UsagePast } from "@neore/client-runtime/device-usage";
import { groupPrograms } from "@neore/client-runtime/device-usage";

import { formatMemory, formatShare } from "./format";

const MOST_PROGRAMS = 5;
/** In English whoever sends it, so that whoever reads it can. */
const LOCALE = "en";

const share = ({ cpu, memoryKb }: Share): string => `processor ${formatShare(cpu, LOCALE)}, memory ${formatMemory(memoryKb, LOCALE)}`;

/** The name of a program is what somebody called a file: one line of plain characters, cut short. */
const plain = (name: string): string => name.replaceAll(/[^\w .()+-]/gu, "").slice(0, 40);

const slowLine = ({ areOthersMore, from, kind, sessionId, to, worst }: SlowTime): string =>
    [
        `${new Date(from).toISOString()} to ${to === undefined ? "now" : new Date(to).toISOString()}: ${kind} short, ${share(worst)}`,
        sessionId === undefined ? "no chat to blame" : "a chat used the most",
        ...(areOthersMore ? ["other apps used more than Neore"] : []),
        `heaviest: ${worst.programs.map(({ name }) => plain(name)).join(", ")}`,
    ].join("; ");

/**
 * The text of "Copy report": figures, the names of agents and programs, and times. It is built from this list and nothing else, so it can hold no title,
 * path, address or id of a chat.
 */
export const usageReport = (now: UsageNow, past: UsagePast, client: string): string => {
    const lines = [
        "Neore diagnostics: what the coding agents use",
        `App: ${client}`,
        `Measured: ${new Date(now.at).toISOString()}`,
        `Computer: ${share(now.computer)} of ${formatMemory(now.computer.totalMemoryKb, LOCALE)}`,
        `Runs short: ${now.short.join(", ") || "nothing"}`,
        `Neore itself: ${share(now.app)}, ${String(now.app.programs.length)} programs`,
        ...now.sessions.flatMap((session, index) => [
            `Chat ${String(index + 1)}${session.isLeft ? " (left over)" : ""}: ${plain(session.agentName ?? "ended")}, ${session.isBusy ? "working" : "idle"}, ${share(session)}, ${String(session.programs.length)} programs`,
            ...groupPrograms(session.programs, "memoryKb")
                .slice(0, MOST_PROGRAMS)
                .map((group) => `  ${plain(group.name)} x${String(group.count)}: ${share(group)}`),
        ]),
        `Slow in 7 days: ${past.isKept ? String(past.slow.length) : "not kept"}`,
        ...past.slow.map((slow) => `  ${slowLine(slow)}`),
    ];

    return lines.join("\n");
};
