/**
 * The functions of the job that gives back the files of deleted messages (`agent/file-release.ts`), for `lunoraTest({ functions })`: a test that
 * pins a file's count after a delete runs `harness.scheduler.runPending()` first, as the job does in production once the delete has committed.
 * Loaded when asked for, so a suite that mocks the generated references has done so before the module reads them.
 */
export const fileReleaseFunctions = async () => {
    const { applyFileReleases, claimFileReleases, releaseDeletedFiles } = await import("../lunora/agent/file-release");

    return {
        "agent_file_release:applyFileReleases": applyFileReleases as never,
        "agent_file_release:claimFileReleases": claimFileReleases as never,
        "agent_file_release:releaseDeletedFiles": releaseDeletedFiles as never,
    };
};
