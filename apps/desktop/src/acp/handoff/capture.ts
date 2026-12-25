import type { MoveGit } from "../move/enumerate";
import { listOf, totalsOf } from "../move/plan";
import type { Stop } from "../move/stop";
import { asStopped, stopFor } from "../move/stop";
import { folderKey, worktreeKey } from "../worktree-locks";
import type { HandoffEnvironment } from "./environment";
import { PUSH } from "./private-git";
import { dropPushRecord, keepPushRecord } from "./push-record";
import { handoffRef, isCommitId } from "./repo";
import { sealOf } from "./repo-key";
import { withScratch } from "./scratch";
import type { Snapshot } from "./snapshot";
import { takeSnapshot } from "./snapshot";
import type { HandoffCaptured, HandoffPlan, HandoffRequest, HandoffWhy } from "./types";
import { HandoffRefused, handoffWord } from "./types";

/** Who a snapshot is by when the person's git knows no name or address for them. */
const FALLBACK = { email: "handoff@neore.invalid", name: "Neore" } as const;

/** The line `push --porcelain` prints for a ref that was not taken, by the remote's own answer or by git before it sent anything. */
const REJECTED = /^!\t[^\t]*\t\[(?:remote )?rejected\]/mu;

const rootOf = (request: HandoffRequest): string => request.worktree?.path ?? request.folderPath;

export const requireKey = async (env: HandoffEnvironment): Promise<string> => {
    const key = await env.key();

    if (key === undefined) {
        throw new HandoffRefused("failed");
    }

    return key;
};

export const requireSupported = (env: HandoffEnvironment): void => {
    if ((env.platform ?? process.platform) === "win32") {
        throw new HandoffRefused("unsupported_platform");
    }
};

/** A run of the app in the session's root (a quit asks first, an unpair stops it), with the call's own end. */
export const running = async <Result>(
    request: HandoffRequest,
    env: HandoffEnvironment,
    expiresAt: number,
    work: (stop: Stop) => Promise<Result>,
): Promise<Result> => {
    const run = env.run(rootOf(request));

    if (run === undefined) {
        throw new HandoffRefused("work_running");
    }

    const stop = stopFor(env, expiresAt, request.sessionId);

    stop.attach(run);

    try {
        stop.check();

        return await work(stop);
    } catch (error) {
        // A push cut off by the stop is told as what it left behind, not as the stop.
        throw error instanceof HandoffRefused && error.phrase === "push_unknown" ? error : asStopped(error, stop);
    } finally {
        stop.dispose();
        run.end();
    }
};

/** `plan`: what would be carried, for the person to confirm. Reads only: the remote is asked which commits it has, and nothing of the work goes to it. */
export const planHandoff = async (request: HandoffRequest, env: HandoffEnvironment, expiresAt: number): Promise<HandoffPlan> => {
    requireSupported(env);

    const blocker = env.sessions.blocker(request.sessionId ?? "");

    if (blocker !== undefined) {
        throw new HandoffRefused(handoffWord(blocker));
    }

    const key = await requireKey(env);

    return await running(
        request,
        env,
        expiresAt,
        async (stop) =>
            await withScratch(env, async (scratch) => {
                const { entries, omitted, outgoing, token } = await takeSnapshot(request, env, key, scratch, stop);
                const document = { commits: outgoing.commits.length, phrase: "planned" as const, token };

                return { ...document, ...listOf<HandoffWhy>(entries, omitted, document) };
            }),
    );
};

/** Who a snapshot is by when the person's git is not told: without this git would make an address up from this computer's name. */
const identityFlags = async (run: MoveGit): Promise<string[]> => {
    const email = await run(["config", "--get", "user.email"]);
    const name = await run(["config", "--get", "user.name"]);

    return email.code === 0 && name.code === 0 ? [] : ["-c", `user.email=${FALLBACK.email}`, "-c", `user.name=${FALLBACK.name}`];
};

/** The commit of a confirmed snapshot, or the last commit itself when the folder adds nothing to it. No hook runs and nothing is signed. */
const commitSnapshot = async ({ git, isClean, tree }: Snapshot, id: string): Promise<string> => {
    if (isClean) {
        return git.head;
    }

    const made = await git.build([...(await identityFlags(git.build)), "commit-tree", tree, "-p", git.head, "-m", `Neore handoff ${id}`]);

    if (made.code !== 0 || !isCommitId(made.stdout.trim())) {
        throw new HandoffRefused("git_failed");
    }

    return made.stdout.trim();
};

/**
 * Pushes this commit on this branch, which must not be there yet, to the address that was checked, as literals.
 *
 * Only a line that says the ref was rejected proves that nothing landed: the record of the push goes again, and it is `push_failed`. After any other end (a
 * deadline, a quit, a line that broke) the remote can still take the branch a moment later. That is `push_unknown`, and the record stays for a delete.
 */
const pushBranch = async (env: HandoffEnvironment, id: string, { address, git }: Snapshot, commit: string, expiresAt: number): Promise<void> => {
    const ref = handoffRef(id);
    const now = (env.now ?? Date.now)();

    try {
        await keepPushRecord(env.pushes, id, { at: now, commit });
    } catch {
        throw new HandoffRefused("git_failed");
    }

    let printed = "";

    try {
        const pushed = await git.remote(address)([...PUSH, "--porcelain", `--force-with-lease=${ref}:`, "--", address.url, `${commit}:${ref}`], {
            timeoutMs: Math.max(1, expiresAt - now),
        });

        if (pushed.code === 0) {
            return;
        }

        printed = pushed.stdout;
    } catch {
        // Cut off: nothing is known of its end.
    }

    if (!REJECTED.test(printed)) {
        throw new HandoffRefused("push_unknown");
    }

    await dropPushRecord(env.pushes, id);

    throw new HandoffRefused("push_failed");
};

/**
 * `capture`: makes the snapshot the person confirmed again, refuses unless it is that one to the byte (`token`), and pushes it as one branch. The session
 * takes no turn meanwhile. Nothing is written to the repository: the commit is made and pushed from the private directory. The folder's lock is taken only for
 * a last look at the files, never while the remote is waited for.
 */
export const captureHandoff = async (request: HandoffRequest, env: HandoffEnvironment, expiresAt: number): Promise<HandoffCaptured> => {
    const { handoffId, sessionId, token } = request;

    requireSupported(env);

    if (handoffId === undefined || sessionId === undefined || token === undefined) {
        throw new HandoffRefused("failed");
    }

    const release = env.sessions.hold(sessionId);

    if (release === undefined) {
        throw new HandoffRefused(handoffWord(env.sessions.blocker(sessionId) ?? "not_idle"));
    }

    const lock = request.worktree === undefined ? folderKey(request.folderId) : worktreeKey(request.folderId, request.worktree.id);
    // A restore, a start or a removal that holds the root is work running there: said at once, never waited for.
    const requireFree = (): void => {
        if (env.locks.isHeld(lock)) {
            throw new HandoffRefused("work_running");
        }
    };

    try {
        const key = await requireKey(env);

        requireFree();

        return await running(
            request,
            env,
            expiresAt,
            async (stop) =>
                await withScratch(env, async (scratch) => {
                    const snapshot = await takeSnapshot(request, env, key, scratch, stop);
                    const { entries, isClean, omitted, outgoing, outgoingNow, requireUnchanged } = snapshot;

                    if (snapshot.token !== token) {
                        throw new HandoffRefused("changed_since");
                    }

                    if (isClean && outgoing.commits.length === 0) {
                        throw new HandoffRefused("nothing_to_carry");
                    }

                    requireFree();
                    await env.locks.run(lock, requireUnchanged);

                    const commit = await commitSnapshot(snapshot, handoffId);
                    // The scan can take minutes. A branch that was deleted on the remote meanwhile makes the push carry commits nobody was shown.
                    const latest = await outgoingNow();

                    if (latest.commits.join(" ") !== outgoing.commits.join(" ")) {
                        throw new HandoffRefused("changed_since");
                    }

                    stop.check();
                    await pushBranch(env, handoffId, snapshot, commit, expiresAt);

                    return { commits: outgoing.commits.length, phrase: "captured", seal: sealOf(key, commit), totals: totalsOf(entries, omitted) };
                }),
        );
    } finally {
        release();
    }
};
