/**
 * One page of a pull request's files, with the comparison it was read at. The host's files read names no revision, so the pull
 * request's head and base are read before and after it: a page is returned only when both reads agree, and it carries that
 * comparison. A push or retarget in between is refused (as a host error), so a page is never taken for another comparison's.
 */
import type { HostDriver } from "./driver";
import type { HostRequest } from "./origin-fetch";
import { HostApiError } from "./origin-fetch";
import type { FilePage, PullComparison, PullRequestRef } from "./types";

export const sameComparison = (left: PullComparison, right: PullComparison): boolean =>
    left.baseBranch === right.baseBranch && left.baseSha === right.baseSha && left.headSha === right.headSha;

export const readFilesPage = async (
    driver: Pick<HostDriver, "listFiles" | "readComparison">,
    request: HostRequest,
    ref: PullRequestRef,
    page: number,
    /** The comparison the first page of this read was read at: a later page is held to it with one read after it, not two around it. */
    expected?: PullComparison,
): Promise<FilePage & { comparison: PullComparison }> => {
    const before = expected ?? (await driver.readComparison(request, ref));
    const files = await driver.listFiles(request, ref, page);
    const after = await driver.readComparison(request, ref);

    if (!sameComparison(before, after)) {
        throw new HostApiError("The pull request changed while its files were read", 409);
    }

    return { ...files, comparison: after };
};
