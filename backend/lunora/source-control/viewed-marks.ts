/**
 * Which files a person has viewed, for a host that keeps no such marks: Neore keeps them (`viewedFileMarks`), under the caller, the
 * pull request and the content the file had. The host names that content (`HostDriver.readFileVersions`), so a mark holds through
 * pushes that leave the file alone, and reads as "changed" once one does not.
 */
import type { HostDriver } from "./driver";
import type { HostRequest } from "./origin-fetch";
import type { PullRequestRef, ViewedFile } from "./types";

/** Files marked on one pull request: as many as any of these hosts lists. */
export const MAX_VIEWED_MARKS = 1000;
/** What the marks of one pull request may take as JSON; a row has a ceiling, and a path can be long. */
export const MAX_VIEWED_MARKS_BYTES = 1_000_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long marks are kept after the last one was set. */
export const MARKS_KEPT_MS = 90 * DAY_MS;
/** How long they are kept once the pull request was seen merged or closed. */
export const MARKS_KEPT_AFTER_CLOSE_MS = 14 * DAY_MS;

interface ViewedMark {
    /** The head the mark was set at: while the pull request is still there, the file cannot have changed. */
    headSha: string;
    path: string;
    /** What names the file's content at that head. */
    version: string;
}

type VersionReader = Pick<HostDriver, "readFileVersions">;

/** Content the host names no id for (a submodule) is held to the commit it was seen at. */
const versionIn = (versions: ReadonlyMap<string, string>, path: string, headSha: string): string => versions.get(path) ?? `commit:${headSha}`;

const readVersions = async (
    driver: VersionReader,
    request: HostRequest,
    ref: PullRequestRef,
    at: { baseSha: string; headSha: string },
    paths: string[],
): Promise<ReadonlyMap<string, string>> => {
    if (driver.readFileVersions === undefined) {
        throw new Error("A driver without viewed marks has to name its files' versions");
    }

    return paths.length === 0 ? new Map<string, string>() : await driver.readFileVersions(request, ref, at, paths);
};

/** The mark for `path` as it is at `at`. */
export const markAt = async (
    driver: VersionReader,
    request: HostRequest,
    ref: PullRequestRef,
    at: { baseSha: string; headSha: string },
    path: string,
): Promise<ViewedMark> => {
    return { headSha: at.headSha, path, version: versionIn(await readVersions(driver, request, ref, at, [path]), path, at.headSha) };
};

/** Where each mark stands now. The host is asked only about files marked at an earlier head. */
export const viewedStatesAt = async (
    driver: HostDriver,
    request: HostRequest,
    ref: PullRequestRef,
    marks: ReadonlyArray<ViewedMark>,
): Promise<ViewedFile[]> => {
    const at = await driver.readComparison(request, ref);
    const earlier = marks.filter((mark) => mark.headSha !== at.headSha).map((mark) => mark.path);
    const versions = await readVersions(driver, request, ref, at, earlier);

    return marks.map(({ headSha, path, version }) => {
        const isSame = headSha === at.headSha || version === versionIn(versions, path, at.headSha);

        return { path, state: isSame ? "viewed" : "changed" };
    });
};
