/**
 * One page of a pull request's files, with the comparison it was read at. The host's files read names no revision, so the pull
 * request's head and base are read before and after it: a page is returned only when both reads agree, and it carries that
 * comparison. A push or retarget in between is refused (as a host error), so a page is never labelled with a comparison it was not read at.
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
export const requireSameComparison = (current: PullComparison, expected: PullComparison): void => {
    if (expected.baseSha === "" || current.baseSha === "" || !sameComparison(expected, current)) {
        throw new HostApiError("The pull request changed since this diff was shown", 409, false, {
            detail: "The pull request changed since this diff was shown. Refresh and try again.",
        });
    }
};

export const requireComparison = async (
    driver: Pick<HostDriver, "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    expected: PullComparison,
): Promise<void> => {
    requireSameComparison(await driver.readComparison(request, ref), expected);
};

/**
 * Runs one paged read of a pull request between two reads of its comparison, and returns the page with the comparison both agree on. A later
 * page is not held to the first page's comparison here: it carries the one it was read at, and the client that holds the first page's
 * tells a change from it and starts the list over (a refusal here would only read as a host error, and a retry would keep failing).
 */
const readAtComparison = async <Page extends object>(
    driver: Pick<HostDriver, "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    read: () => Promise<Page>,
    what: string,
): Promise<Page & { comparison: PullComparison }> => {
    const before = await driver.readComparison(request, ref);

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
): Promise<FilePage & { comparison: PullComparison }> =>
    await readAtComparison(driver, request, ref, async () => await driver.listFiles(request, ref, page), "files");

/** One page of a pull request's commits, read the same way: a force-push or retarget between its reads refuses the page. */
export const readCommitsPage = async (
    driver: Pick<HostDriver, "listCommits" | "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    page: number,
): Promise<CommitPage & { comparison: PullComparison }> =>
    await readAtComparison(driver, request, ref, async () => await driver.listCommits(request, ref, page), "commits");
