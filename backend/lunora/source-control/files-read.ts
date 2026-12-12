/**
 * One page of a pull request's files, with the comparison it was read at. The host's files read names no revision, so the pull
 * request's head and base are read before and after it: a page is returned only when both reads agree, and it carries that
 * comparison. A push or retarget in between is refused (as a host error), so a page is never taken for another comparison's.
 */
import type { HostDriver } from "./driver";
import type { HostRequest } from "./origin-fetch";
import { HostApiError } from "./origin-fetch";
import type { CommitPage, FilePage, PullComparison, PullRequestRef } from "./types";

export const sameComparison = (left: PullComparison, right: PullComparison): boolean =>
    left.baseBranch === right.baseBranch && left.baseSha === right.baseSha && left.headSha === right.headSha;

/**
 * Refuses a write made against a comparison the pull request has since left. A client sends the comparison its reviewer saw, and a
 * write that waited (offline, paused) is held to it: the host is asked for the current one and a difference is a refusal (409), so
 * a mark never lands on changes the reviewer has not seen. A comparison without a base commit (the driver reports a host that omits it
 * as an empty one) names no base revision to hold the write to, so two empty ones are not a match: that is refused too.
 */
export const requireComparison = async (
    driver: Pick<HostDriver, "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    expected: PullComparison,
): Promise<void> => {
    const current = await driver.readComparison(request, ref);

    if (expected.baseSha === "" || current.baseSha === "" || !sameComparison(expected, current)) {
        throw new HostApiError("The pull request changed since this diff was shown", 409, false, {
            detail: "The pull request changed since this diff was shown. Refresh and try again.",
        });
    }
};

/** Runs one paged read of a pull request between two reads of its comparison, and returns the page with the comparison both agree on. */
const readAtComparison = async <Page extends object>(
    driver: Pick<HostDriver, "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    read: () => Promise<Page>,
    expected: PullComparison | undefined,
    what: string,
): Promise<Page & { comparison: PullComparison }> => {
    const before = await driver.readComparison(request, ref);

    // A later page is held to the first page's comparison by a live read before it AND one after it, so a page read while the pull
    // request was elsewhere is not taken for the first page's. A pull request that leaves and returns between the two reads cannot be told apart.
    if (expected !== undefined && !sameComparison(expected, before)) {
        throw new HostApiError(`The pull request changed while its ${what} were read`, 409);
    }

    const page = await read();
    const after = await driver.readComparison(request, ref);

    if (!sameComparison(before, after)) {
        throw new HostApiError(`The pull request changed while its ${what} were read`, 409);
    }

    return { ...page, comparison: after };
};

export const readFilesPage = async (
    driver: Pick<HostDriver, "listFiles" | "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    page: number,
    /** The comparison the first page of this read was read at: a later page is held to it by a live read before the page and one after it. */
    expected?: PullComparison,
): Promise<FilePage & { comparison: PullComparison }> =>
    await readAtComparison(driver, request, ref, async () => await driver.listFiles(request, ref, page), expected, "files");

/** One page of a pull request's commits, read the same way: a force-push or retarget between its reads refuses the page. */
export const readCommitsPage = async (
    driver: Pick<HostDriver, "listCommits" | "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    page: number,
    expected?: PullComparison,
): Promise<CommitPage & { comparison: PullComparison }> =>
    await readAtComparison(driver, request, ref, async () => await driver.listCommits(request, ref, page), expected, "commits");
