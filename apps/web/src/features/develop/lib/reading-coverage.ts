import type { Reading } from "./findings";
import { coverageOf } from "./findings";

/**
 * How much of this commit Neore's last reading covered, for the one line the card says of it (the findings tab has its own, fuller one).
 * - `full`: this commit, and every file that matters was read.
 * - `partial`: this commit, with `read` of `considered` files read; files left out on purpose (mechanical ones) are not counted as missing.
 * - `earlier`: another commit than this one.
 * - `computer`: a reading made on a computer, which does not say which files it read.
 * - `none`: no reading yet.
 */
export type ReadingCoverage = { kind: "computer" | "earlier" | "full" | "none" } | { considered: number; kind: "partial"; read: number };

export const readingCoverageOf = (reading: Reading | null, headSha: string): ReadingCoverage => {
    const coverage = coverageOf(reading, headSha);

    if (coverage.kind !== "counted") {
        return coverage.kind === "computer" && coverage.newer ? { kind: "earlier" } : { kind: coverage.kind };
    }

    if (coverage.newer) {
        return { kind: "earlier" };
    }

    const mechanical = coverage.files.filter((file) => file.state === "mechanical").length;
    const considered = coverage.total - mechanical;
    // A cut list of unread files names fewer mechanical ones than there are, so it never hides a missing one.
    const missing = Math.max(0, considered - coverage.read) + coverage.notListed;

    return missing > 0 ? { considered: considered + coverage.notListed, kind: "partial", read: coverage.read } : { kind: "full" };
};
