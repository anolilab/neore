import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

import type { UsageProgram } from "@/lib/native/device-usage";

/** What a program is for, where its own name does not say. Only by the name: what it was started with is never read. */
const LABELS: ReadonlyArray<readonly [RegExp, MessageDescriptor]> = [
    [/^(?:chrome-headless-shell|headless_shell|Google Chrome for Testing|chromium|Chromium)/u, msg`Browser for tests`],
    [/^neore-host/u, msg`Neore helper`],
    [/^(?:ba|da|fi|[zkc]|tc)?sh$|^(?:powershell|pwsh|cmd)$/u, msg`Command line`],
];

export const programLabel = (name: string): MessageDescriptor | undefined => LABELS.find(([pattern]) => pattern.test(name))?.[1];

export interface ProgramGroup {
    count: number;
    cpu: number;
    memoryKb: number;
    name: string;
    /** When the first of them began. */
    startedAt: number;
}

/** Programs of one name as one row, the largest first: a test runner's ten workers say nothing one by one. */
export const groupPrograms = (programs: ReadonlyArray<UsageProgram>, by: "cpu" | "memoryKb"): ProgramGroup[] => {
    const groups = new Map<string, ProgramGroup>();

    for (const { cpu, memoryKb, name, startedAt } of programs) {
        const group = groups.get(name) ?? { count: 0, cpu: 0, memoryKb: 0, name, startedAt };

        groups.set(name, {
            count: group.count + 1,
            cpu: group.cpu + cpu,
            memoryKb: group.memoryKb + memoryKb,
            name,
            startedAt: Math.min(group.startedAt, startedAt),
        });
    }

    return Array.from(groups, ([, group]) => group).toSorted((left, right) => right[by] - left[by]);
};

export interface TreeRow {
    depth: number;
    program: UsageProgram;
}

/** Parents before their children, each with how deep it stands. A list with a loop (a bad reading) still ends. */
export const programTree = (programs: ReadonlyArray<UsageProgram>): TreeRow[] => {
    const known = new Set(programs.map(({ pid }) => pid));
    const rows: TreeRow[] = [];
    const seen = new Set<number>();
    const add = (program: UsageProgram, depth: number): void => {
        if (seen.has(program.pid)) {
            return;
        }

        seen.add(program.pid);
        rows.push({ depth, program });

        for (const child of programs) {
            if (child.ppid === program.pid) {
                add(child, depth + 1);
            }
        }
    };

    for (const program of programs) {
        if (!known.has(program.ppid)) {
            add(program, 0);
        }
    }

    for (const program of programs) {
        add(program, 0);
    }

    return rows;
};
