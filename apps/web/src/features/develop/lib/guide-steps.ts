import { numberDiffLines } from "@neore/client-runtime";

import type { LineRange } from "./guide";

type StopKind = "core" | "dependent" | "mechanical" | "uncovered";

export interface StepStop {
    files: ReadonlyArray<{ path: string; ranges: ReadonlyArray<LineRange> }>;
    id: string;
    kind: StopKind;
    title: string;
}

export interface StepFile {
    /** Every hunk of the file that some step shows: a comment on one of these is drawn where its step shows it, not forced open elsewhere. */
    claimed: ReadonlySet<number>;
    /** Hunks this step shows open, by the position of their header in the patch. Meaningful only when `whole` is false. */
    hunks: ReadonlySet<number>;
    /** This step is the first to name the file: the hunks no step claims stay folded here, and what hangs off the file is drawn here. */
    isFirst: boolean;
    path: string;
    /** Hunks this step names that an earlier step shows: the number of the earliest one (counted from 1), and how many. */
    shownIn: ReadonlyArray<{ count: number; step: number }>;
    /** The whole file, drawn without a part: a list step that is the only one to name it. */
    whole: boolean;
}

export interface PlannedStep {
    files: StepFile[];
    /** The step is a list of files that open on request, not open diffs. */
    isList: boolean;
    kind: StopKind;
    stopId: string | null;
    title: string;
}

/** Each hunk of a patch, by the position of its header, with the lines it has on each side. */
const hunkSpans = (patch: string | null): { at: number; new: [number, number] | null; old: [number, number] | null }[] => {
    if (patch === null || patch === "") {
        return [];
    }

    const spans: { at: number; new: [number, number] | null; old: [number, number] | null }[] = [];

    for (const [at, line] of numberDiffLines(patch).entries()) {
        if (line.kind === "hunk") {
            spans.push({ at, new: null, old: null });
            continue;
        }

        const span = spans.at(-1);

        if (span === undefined) {
            continue;
        }

        if (line.newLine !== null) {
            span.new = [Math.min(span.new?.[0] ?? line.newLine, line.newLine), Math.max(span.new?.[1] ?? line.newLine, line.newLine)];
        }

        if (line.oldLine !== null) {
            span.old = [Math.min(span.old?.[0] ?? line.oldLine, line.oldLine), Math.max(span.old?.[1] ?? line.oldLine, line.oldLine)];
        }
    }

    return spans;
};

const touches = (span: [number, number] | null, range: LineRange): boolean => span !== null && span[0] <= range.end && range.start <= span[1];

/** The position of the header of the hunk of `patch` that shows this line, `undefined` when the patch does not show it. */
export const hunkOfLine = (patch: string | null, item: { line: number; side: "new" | "old" }): number | undefined =>
    hunkSpans(patch).find((span) => touches(item.side === "old" ? span.old : span.new, { end: item.line, side: item.side, start: item.line }))?.at;

/**
 * Which hunks each step shows. A hunk belongs to the first step whose ranges touch it; a file without ranges in a step takes all its hunks that no
 * earlier step has; a hunk no step names stays folded in the first step that names the file. A step that names lines an earlier step shows says where.
 * Steps that are lists (mechanical changes, files the guide did not place) open whole on request and take no hunk from the others. A changed
 * file no step names ends in a step of its own.
 */
export const planSteps = (stops: ReadonlyArray<StepStop>, files: ReadonlyArray<{ patch: string | null; path: string }>, notPlacedTitle = ""): PlannedStep[] => {
    const spansOf = new Map(files.map((file) => [file.path, hunkSpans(file.patch)] as const));
    const claimed = new Map<string, Map<number, number>>();
    const firstStep = new Map<string, number>();
    const planned: PlannedStep[] = [];
    const named = new Set(stops.flatMap((stop) => stop.files.map((file) => file.path)));
    const missing = files.filter((file) => !named.has(file.path)).map((file) => file.path);
    const all: StepStop[] = [
        ...stops,
        ...(missing.length > 0
            ? [
                  {
                      files: missing.map((path) => {
                          return { path, ranges: [] };
                      }),
                      id: "",
                      kind: "uncovered" as const,
                      title: notPlacedTitle,
                  },
              ]
            : []),
    ];

    for (const [index, stop] of all.entries()) {
        const isList = stop.kind === "mechanical" || stop.kind === "uncovered";
        const entries = new Map<string, StepFile>();

        for (const file of stop.files) {
            const spans = spansOf.get(file.path);

            if (spans === undefined || entries.has(file.path)) {
                continue;
            }

            const owners = claimed.get(file.path) ?? new Map<number, number>();
            const earlier = firstStep.get(file.path);
            const hunks = new Set<number>();
            const shown = new Map<number, number>();

            if (!isList) {
                const wanted =
                    file.ranges.length === 0
                        ? spans
                        : spans.filter((span) => file.ranges.some((range) => touches(range.side === "old" ? span.old : span.new, range)));

                for (const span of wanted) {
                    const owner = owners.get(span.at);

                    if (owner === undefined) {
                        owners.set(span.at, index);
                        hunks.add(span.at);
                    } else {
                        shown.set(owner, (shown.get(owner) ?? 0) + 1);
                    }
                }

                claimed.set(file.path, owners);
            } else if (earlier !== undefined) {
                shown.set(earlier, 0);
            }

            if (earlier === undefined) {
                firstStep.set(file.path, index);
            }

            entries.set(file.path, {
                claimed: new Set(),
                hunks,
                isFirst: earlier === undefined,
                path: file.path,
                shownIn: [...shown].map(([step, count]) => {
                    return { count, step: step + 1 };
                }),
                whole: isList && earlier === undefined,
            });
        }

        planned.push({ files: [...entries.values()], isList, kind: stop.kind, stopId: stop.id === "" ? null : stop.id, title: stop.title });
    }

    for (const step of planned) {
        for (const file of step.files) {
            file.claimed = new Set(claimed.get(file.path)?.keys());
        }
    }

    return planned;
};

/**
 * The step that shows each item (a finding, a thread) in its code: the one whose hunk holds the line, else the first step that names the file.
 * `-1` for an item on a file no step names.
 */
export const stepsOfItems = (
    plan: ReadonlyArray<PlannedStep>,
    files: ReadonlyArray<{ patch: string | null; path: string }>,
    items: ReadonlyArray<{ line: number | null; path: string; side: "new" | "old" }>,
): number[] => {
    const spansOf = new Map(files.map((file) => [file.path, hunkSpans(file.patch)] as const));

    return items.map((item) => {
        const span =
            item.line === null
                ? undefined
                : spansOf.get(item.path)?.find((candidate) =>
                      touches(item.side === "old" ? candidate.old : candidate.new, {
                          end: item.line as number,
                          side: item.side,
                          start: item.line as number,
                      }),
                  );
        const owner = span === undefined ? -1 : plan.findIndex((step) => step.files.some((file) => file.path === item.path && file.hunks.has(span.at)));

        return owner === -1 ? plan.findIndex((step) => step.files.some((file) => file.path === item.path && file.isFirst)) : owner;
    });
};
