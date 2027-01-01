import type { DiffSide } from "@neore/backend/source-control/types";

/**
 * One part of a file's diff: a step of the guide, or the code under a finding. Each is given the file's whole patch and draws only some of its
 * hunks, so that a comment, a thread or a draft on a hunk is drawn in exactly one part.
 */
export interface ReviewPart {
    /** Every hunk some step shows, by the position of its header in the patch, and the part that shows it. */
    claimedBy?: ReadonlyMap<number, number>;
    /** The hunks shown open, by the position of their header in the patch. */
    hunks: ReadonlySet<number>;

    /**
     * Names this part among the parts of the file. With it, a hunk the person opens by hand is opened here and nowhere else; without it, a hunk
     * opened by hand is opened in this diff only.
     */
    id?: number;
    /** This part draws what hangs off the whole file: the comments on lines the patch does not show, and the ones kept apart. */
    isFirst: boolean;
    /** Lines a bar marks, as it does those of a comment on several lines: what a finding beside the diff is about. */
    marked?: ReadonlyArray<{ line: number; side: DiffSide; startLine: number | null }>;
    /** Leads to the part that shows a hunk this one folds. */
    onGoTo?: (part: number) => void;
    /** Hunks this part draws as code only: another part draws what hangs off their lines. */
    quiet?: ReadonlySet<number>;
}

export interface PartFold {
    /** The headers of the hunks this part does not draw. */
    folded: ReadonlySet<number>;
    /** The header a line belongs to, by position; -1 before the first. */
    hunkOf: ReadonlyArray<number>;
    /** For a folded hunk that another part draws, that part. */
    leads: ReadonlyMap<number, number>;
}

/**
 * Which hunks a part folds. A hunk is drawn where a step shows it, else where the person opened it by hand, else, when a comment is on it, in the
 * first part of the file: so it is never out of sight and never drawn twice. `commented` holds the positions of the lines that carry a comment;
 * `opened` the hunks opened by hand in any part of the file, and the part that opened each.
 */
export const partFoldOf = ({
    commented,
    lines,
    opened,
    part,
}: {
    commented: ReadonlySet<number>;
    lines: ReadonlyArray<{ kind: string }>;
    opened: ReadonlyMap<number, number>;
    part: ReviewPart;
}): PartFold => {
    const hunkOf: number[] = [];
    let current = -1;

    for (const [at, line] of lines.entries()) {
        current = line.kind === "hunk" ? at : current;
        hunkOf.push(current);
    }

    const byMe = new Set<number>();
    const elsewhere = new Map<number, number>();

    for (const [hunk, by] of opened) {
        if (by === part.id) {
            byMe.add(hunk);
        } else {
            elsewhere.set(hunk, by);
        }
    }

    const forced = new Set(
        part.isFirst
            ? [...commented].map((at) => hunkOf[at] ?? -1).filter((hunk) => hunk >= 0 && part.claimedBy?.has(hunk) !== true && !elsewhere.has(hunk))
            : [],
    );
    const folded = new Set<number>();
    const leads = new Map<number, number>();

    for (const [at, line] of lines.entries()) {
        if (line.kind !== "hunk" || part.hunks.has(at) || forced.has(at) || byMe.has(at)) {
            continue;
        }

        folded.add(at);

        const by = part.claimedBy?.get(at) ?? elsewhere.get(at);

        if (by !== undefined) {
            leads.set(at, by);
        }
    }

    return { folded, hunkOf, leads };
};
