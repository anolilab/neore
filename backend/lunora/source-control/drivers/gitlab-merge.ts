/**
 * Merging on GitLab, by hand or once its checks pass. How a merge lands is the project's setting, not a choice of the call: a merge
 * commit, or a fast-forward that puts the commits on the branch as they are. Only squashing is chosen for each merge, and not
 * where the project requires or forbids it.
 */
import z from "zod/v4";

import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import type { BranchDeletion, MergedPullRequest, MergeMethod, MergeState, PullRequestRef } from "../types";
import type { GitlabHost, MergeRequest } from "./gitlab-host";
import { asMissingRight, byId, headOf, projectPathOf, readWritten, refused, SHA, unconfirmed } from "./gitlab-host";
import { BRANCH_STAYS_REASON, commitMessageOf } from "./shared";

/** `detailed_merge_status`, as ours. Every other status is a rule that is not met yet, so it reads as blocked. */
const MERGE_STATES: Record<string, MergeState> = {
    approvals_syncing: "unknown",
    checking: "unknown",
    conflict: "conflicting",
    draft_status: "draft",
    mergeable: "clean",
    need_rebase: "behind",
    not_open: "unknown",
    preparing: "unknown",
    unchecked: "unknown",
};

export const mergeStateOf = (status: string | undefined): MergeState => (status === undefined ? "unknown" : (MERGE_STATES[status] ?? "blocked"));

const mergeSettingsSchema = z.object({
    default_branch: z.string().nullable().optional(),
    merge_method: z.string().optional(),
    squash_option: z.string().optional(),
});

const branchSchema = z.object({ can_push: z.boolean().optional(), protected: z.boolean() });

type MergeSettings = z.infer<typeof mergeSettingsSchema>;

/** What a merge here can be, the one the merge request is set to first. None when the project does not say how it merges. */
const methodsOf = ({ merge_method: landing, squash_option: squash }: MergeSettings, mergeRequest: MergeRequest): MergeMethod[] => {
    if (landing === undefined) {
        return [];
    }

    if (squash === "always") {
        return ["squash"];
    }

    // A fast-forward puts the commits on the target branch without a merge commit, which is what `rebase` means here.
    const whole = landing === "ff" ? "rebase" : "merge";

    if (squash === "never") {
        return [whole];
    }

    return (mergeRequest.squash_on_merge ?? mergeRequest.squash) === true ? ["squash", whole] : [whole, "squash"];
};

const AUTO_MERGE_QUERY = `query ($id: MergeRequestID!) {
  mergeRequest(id: $id) { autoMergeEnabled availableAutoMergeStrategies userPermissions { canMerge } }
}`;

const autoMergeSchema = z.object({
    mergeRequest: z
        .object({
            autoMergeEnabled: z.boolean(),
            availableAutoMergeStrategies: z.array(z.string()).nullable(),
            userPermissions: z.object({ canMerge: z.boolean() }),
        })
        .nullable(),
});

// REST's `auto_merge` merges at once when nothing is left to wait for. A named strategy never does.
const ACCEPT_MUTATION = `mutation ($input: MergeRequestAcceptInput!) {
  mergeRequestAccept(input: $input) { errors mergeRequest { autoMergeEnabled state } }
}`;

const acceptedSchema = z.object({
    mergeRequestAccept: z
        .object({ errors: z.array(z.string()), mergeRequest: z.object({ autoMergeEnabled: z.boolean(), state: z.string() }).nullable() })
        .nullable(),
});

const mergedSchema = z.object({
    merge_commit_sha: z.string().nullable().optional(),
    sha: z.string().nullable(),
    squash_commit_sha: z.string().nullable().optional(),
    state: z.string(),
});

/** The commit a merge put on the target branch: a fast-forward makes none of its own, so the head is it. */
const mergedShaOf = (merged: z.infer<typeof mergedSchema>): string | null => merged.merge_commit_sha ?? merged.squash_commit_sha ?? merged.sha;

const canceledSchema = z.object({ message: z.string().optional(), status: z.string() });

type GitlabMerge = Pick<HostDriver, "getMergeStatus" | "mergePullRequest" | "setAutoMerge">;

export const gitlabMerge = (host: GitlabHost): GitlabMerge => {
    const readSettings = async (request: HostRequest, ref: PullRequestRef): Promise<MergeSettings> =>
        parse(mergeSettingsSchema, await readJson(await request(host.projectPath(ref.repository))));

    const readAutoMerge = async (request: HostRequest, mergeRequest: MergeRequest) => {
        const { mergeRequest: found } = await host.askGraphql(request, AUTO_MERGE_QUERY, byId(mergeRequest), autoMergeSchema);

        if (found === null) {
            throw new HostApiError("The merge request was not found", 404);
        }

        return { canMerge: found.userPermissions.canMerge, enabled: found.autoMergeEnabled, strategies: found.availableAutoMergeStrategies ?? [] };
    };

    /** Whether the source branch may go with the merge. GitLab itself keeps a protected or default one, without a word. */
    const branchDeletionOf = async (
        request: HostRequest,
        ref: PullRequestRef,
        mergeRequest: MergeRequest,
        { default_branch: defaultBranch }: MergeSettings,
    ): Promise<BranchDeletion> => {
        const { source_branch: branch } = mergeRequest;

        if (mergeRequest.source_project_id !== mergeRequest.target_project_id || defaultBranch == null || branch === defaultBranch) {
            return "none";
        }

        try {
            const found = parse(
                branchSchema,
                await readJson(await request(`${host.projectPath(ref.repository)}/repository/branches/${encodeURIComponent(branch)}`)),
            );

            if (found.protected || found.can_push === false) {
                return "none";
            }
        } catch (error) {
            // Gone already, or not shown to this account.
            if (error instanceof HostApiError && !error.rateLimited && [403, 404].includes(error.status)) {
                return "none";
            }

            throw error;
        }

        return mergeRequest.force_remove_source_branch === true ? "chosen" : "offered";
    };

    /** The merge request, once its head is the one the person saw and its project merges the way they chose. */
    const requireMergeable = async (
        request: HostRequest,
        ref: PullRequestRef,
        headSha: string,
        method: MergeMethod,
    ): Promise<{ mergeRequest: MergeRequest; settings: MergeSettings }> => {
        const [mergeRequest, settings] = await Promise.all([host.readMergeRequest(request, ref), readSettings(request, ref)]);

        // GitLab would merge anyway, and not in the way that was asked for.
        if (!methodsOf(settings, mergeRequest).includes(method)) {
            throw refused(`This project's settings do not allow the merge method "${method}".`);
        }

        if (headOf(mergeRequest) !== headSha) {
            throw refused("The merge request has new commits. Look at them before you merge.", 409);
        }

        return { mergeRequest, settings };
    };

    /** Changes what the merge request itself is set to: the merge call can turn these on, and passes over `false`. */
    const setOwn = async (request: HostRequest, path: string, own: { remove_source_branch?: boolean; squash?: boolean }): Promise<void> => {
        await discard(await host.write(request, path, { json: own, method: "PUT" }));
    };

    /**
     * Whether the merge request is already merged at `headSha`: a second tab's merge, or a retry, is then the same merge done. A read
     * the host could not answer may hide one, so it is unconfirmed.
     */
    const alreadyMerged = async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<MergedPullRequest | undefined> => {
        try {
            const merged = parse(mergedSchema, await readJson(await request(host.mergeRequestPath(ref))));

            return merged.state === "merged" && merged.sha === headSha ? { sha: mergedShaOf(merged) } : undefined;
        } catch (error) {
            if (error instanceof HostApiError && (error.rateLimited || error.status === 0 || error.status >= 500)) {
                throw unconfirmed("The host could not say whether the merge request was merged");
            }

            if (error instanceof HostApiError) {
                return undefined;
            }

            throw error;
        }
    };

    return {
        getMergeStatus: async (request, ref) => {
            const [mergeRequest, settings] = await Promise.all([host.readMergeRequest(request, ref), readSettings(request, ref)]);
            const [autoMerge, branchDeletion] = await Promise.all([
                readAutoMerge(request, mergeRequest),
                branchDeletionOf(request, ref, mergeRequest, settings),
            ]);
            const state = mergeStateOf(mergeRequest.detailed_merge_status);

            return {
                // GitLab offers one only while there is something to wait for.
                autoMergeAllowed: autoMerge.canMerge && (autoMerge.enabled || autoMerge.strategies.length > 0),
                autoMergeEnabled: autoMerge.enabled,
                branchDeletion,
                methods: methodsOf(settings, mergeRequest),
                stack: null,
                // GitLab's status is about the change, not about who asks: without the right to merge it is blocked for them.
                state: state === "clean" && !autoMerge.canMerge ? "blocked" : state,
            };
        },
        mergePullRequest: async (request, ref, { commit, deleteSourceBranch, headSha, method }, beforeWrite) => {
            if (!SHA.test(headSha)) {
                throw new HostApiError("Not a commit id", 404);
            }

            const path = host.mergeRequestPath(ref);
            const { mergeRequest, settings } = await requireMergeable(request, ref, headSha, method);

            if (deleteSourceBranch === true && (await branchDeletionOf(request, ref, mergeRequest, settings)) === "none") {
                throw refused(BRANCH_STAYS_REASON);
            }

            // The merge call can turn squashing and the branch's deletion on but passes over `false`, so what the merge request itself is
            // set to goes off first.
            const stopsSquash = method !== "squash" && mergeRequest.squash === true;
            const keepsBranch = deleteSourceBranch === false && mergeRequest.force_remove_source_branch === true;
            const own = (on: boolean) => {
                return { ...(stopsSquash && { squash: on }), ...(keepsBranch && { remove_source_branch: on }) };
            };

            await beforeWrite?.();

            if (stopsSquash || keepsBranch) {
                await setOwn(request, path, own(false)).catch((error: unknown) => {
                    // The caller takes any lost answer from here on for a merge that may have happened.
                    throw error instanceof HostApiError && (error.unconfirmed || error.status === 0 || error.status >= 500)
                        ? refused("GitLab did not change this merge request's own merge settings, so nothing was merged. Try again.")
                        : error;
                });
            }

            let response: Response;

            try {
                response = await asMissingRight(
                    async () =>
                        await host.write(request, `${path}/merge`, {
                            json: {
                                sha: headSha,
                                squash: method === "squash",
                                ...(deleteSourceBranch === true && { should_remove_source_branch: true }),
                                ...(method === "squash" && commit !== undefined && { squash_commit_message: commitMessageOf(commit) }),
                            },
                            method: "PUT",
                        }),
                );
            } catch (error) {
                // What GitLab answers for a merge it will not make is also what one that already happened answers.
                const done =
                    error instanceof HostApiError && !error.rateLimited && [405, 409, 422].includes(error.status)
                        ? await alreadyMerged(request, ref, headSha)
                        : undefined;

                if (done) {
                    return done;
                }

                // Not merged, so its setting goes back to what it was. A merge that may be under way keeps the one it was asked for with.
                if ((stopsSquash || keepsBranch) && error instanceof HostApiError && !error.unconfirmed && error.status < 500) {
                    await setOwn(request, path, own(true)).catch(() => undefined);
                }

                throw error;
            }

            const merged = await readWritten(response, mergedSchema, "the merge");

            if (merged.state === "merged") {
                return { sha: mergedShaOf(merged) };
            }

            // GitLab took the merge and is not done with it, or its answer is older than the merge: what it says now decides.
            const done = await alreadyMerged(request, ref, headSha);

            if (done === undefined) {
                throw unconfirmed("The host took the merge, but does not say that it is done");
            }

            return done;
        },
        setAutoMerge: async (request, ref, enabled, method, headSha, beforeWrite) => {
            if (!enabled) {
                const { merge_when_pipeline_succeeds: isOn, state } = await host.readMergeRequest(request, ref);

                if (state === "merged") {
                    throw refused("The merge request is already merged.", 409);
                }

                if (isOn === false) {
                    return;
                }

                await beforeWrite?.();

                // Deprecated since 19.5 for `cancel_auto_merge`, which older servers do not have; this one stays until version 5 of the API.
                const path = `${host.mergeRequestPath(ref)}/cancel_merge_when_pipeline_succeeds`;
                const response = await asMissingRight(async () => await host.write(request, path, { json: {}, method: "POST" }));
                const canceled = await readWritten(response, canceledSchema, "the auto-merge change");

                // It answers 201 for a refusal too, and says so in the body.
                if (canceled.status !== "success") {
                    throw refused(canceled.message ?? "GitLab did not turn auto-merge off.", 409);
                }

                return;
            }

            if (!SHA.test(headSha)) {
                throw new HostApiError("Not a commit id", 404);
            }

            const { mergeRequest } = await requireMergeable(request, ref, headSha, method);
            const { strategies } = await readAutoMerge(request, mergeRequest);
            // The one GitLab prefers comes first.
            const [strategy] = strategies;

            if (strategy === undefined) {
                throw refused("GitLab offers no auto-merge for this merge request now: it can be merged already, or you may not merge it.");
            }

            await beforeWrite?.();

            const input = {
                iid: String(ref.number),
                projectPath: projectPathOf(mergeRequest),
                sha: headSha,
                squash: method === "squash",
                strategy: strategy.toUpperCase(),
            };
            const { mergeRequestAccept: accepted } = await host.mutate(request, ACCEPT_MUTATION, { input }, acceptedSchema);
            const [reason] = accepted?.errors ?? [];

            if (reason !== undefined) {
                throw refused(reason);
            }

            // The checks may have passed meanwhile, which merges it.
            if (accepted?.mergeRequest?.autoMergeEnabled !== true && accepted?.mergeRequest?.state !== "merged") {
                throw unconfirmed("The host did not confirm the auto-merge change");
            }
        },
    };
};
