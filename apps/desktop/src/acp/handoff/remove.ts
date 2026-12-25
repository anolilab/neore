import { runGitCommand } from "../commit";
import { gitIn, requireMovableRepo } from "../move/enumerate";
import { requireKey, requireSupported, running } from "./capture";
import type { HandoffEnvironment } from "./environment";
import { openPrivateGit, PUSH } from "./private-git";
import { dropPushRecord, pushRecordOf } from "./push-record";
import { handoffRef, isCommitId, requireOrigin } from "./repo";
import { sealOf } from "./repo-key";
import { withScratch } from "./scratch";
import type { HandoffDeleted, HandoffRequest } from "./types";
import { HandoffRefused } from "./types";

/** How long after a push whose end is not known its branch may still appear: a remote can take what it was sent before the line broke. */
const LANDING_MS = 10 * 60_000;

/**
 * `delete`: takes the handoff branch off the remote, and only while it holds the commit that was pushed: one somebody pushed to since is kept, and the
 * remote judges the same once more (`--force-with-lease`). That commit is the one `seal` stands for, or, for a push nobody heard the end of, the one in this
 * computer's own record. A branch that is gone already is deleted; one that never showed after such a push is so only once it cannot arrive any more.
 */
export const deleteHandoff = async (request: HandoffRequest, env: HandoffEnvironment, expiresAt: number): Promise<HandoffDeleted> => {
    const { folderPath, handoffId, repoKey } = request;

    requireSupported(env);

    if (handoffId === undefined) {
        throw new HandoffRefused("failed");
    }

    const key = await requireKey(env);

    return await running(
        request,
        env,
        expiresAt,
        async (stop) =>
            await withScratch(env, async (scratch) => {
                const local = gitIn(folderPath, env.git ?? runGitCommand, stop.signal);

                await requireMovableRepo(local, folderPath);

                const address = await requireOrigin(local, key, repoKey);
                const git = await openPrivateGit({ folder: folderPath, git: env.git, scratch, signal: stop.signal });
                const remote = git.remote(address);
                const ref = handoffRef(handoffId);
                const record = await pushRecordOf(env.pushes, handoffId);
                const seal = request.seal ?? (record && sealOf(key, record.commit));
                const listed = await remote(["ls-remote", "--heads", "--", address.url, ref]);
                const tip = (listed.stdout.split("\t", 1)[0] ?? "").trim();

                if (listed.code !== 0) {
                    throw new HandoffRefused("delete_failed");
                }

                // Never pushed from here as far as this computer knows (the app ended before it could), so whatever is on the remote or is not says nothing.
                if (seal === undefined) {
                    throw new HandoffRefused("branch_unknown");
                }

                if (tip === "" && record !== undefined && request.seal === undefined && (env.now ?? Date.now)() < record.at + LANDING_MS) {
                    throw new HandoffRefused("not_on_remote_yet");
                }

                if (tip !== "") {
                    if (!isCommitId(tip) || sealOf(key, tip) !== seal) {
                        throw new HandoffRefused("branch_changed");
                    }

                    const pushed = await remote([...PUSH, `--force-with-lease=${ref}:${tip}`, "--", address.url, `:${ref}`]);

                    if (pushed.code !== 0) {
                        throw new HandoffRefused("delete_failed");
                    }
                }

                await dropPushRecord(env.pushes, handoffId);

                return { phrase: "deleted" };
            }),
    );
};
