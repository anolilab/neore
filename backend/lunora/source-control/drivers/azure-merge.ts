/**
 * Opening, changing, merging and reverting an Azure DevOps pull request. A merge is asked for by setting the pull request's status to
 * completed, together with the head commit the person saw, which the host checks. It runs in the background, so its end is waited
 * for here: only a pull request the host shows as completed counts as merged.
 */
import z from "zod/v4";

import type { CreatedPullRequest, CreatePullRequestInput } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type { MergedPullRequest, MergeMethod, MergeRequest, MergeState, MergeStatus, PullRequestEdit, PullRequestRef, RevertPullRequestResult } from "../types";
import { DESCRIPTION_CHANGED_REASON } from "../types";
import type { AzureContext, Pull } from "./azure-context";
import { branchOf, headOf, pullSchema, refOf, requireSha, sameId, unconfirmed, withReason } from "./azure-context";
import type { AzurePolicies } from "./azure-policies";

/** The host refuses a longer description. */
const DESCRIPTION_MAX_CHARS = 4000;
const NOBODY = "00000000-0000-0000-0000-000000000000";

/** How often, and how far apart, a merge or revert the host runs in the background is looked at. */
const POLL_ATTEMPTS = 12;
const POLL_INTERVAL_MS = 1000;

/** The host's fourth way, a rebase with a merge commit on top, is none of these and is not offered. */
const STRATEGIES: Record<MergeMethod, { allowed: string; name: string }> = {
    merge: { allowed: "allowNoFastForward", name: "noFastForward" },
    rebase: { allowed: "allowRebase", name: "rebase" },
    squash: { allowed: "allowSquash", name: "squash" },
};

const revertSchema = z.object({
    detailedStatus: z.object({ conflict: z.boolean().nullish(), failureMessage: z.string().nullish() }).nullish(),
    parameters: z.object({ source: z.object({ pullRequestId: z.int().nullish() }).nullish() }).nullish(),
    revertId: z.int(),
    status: z.string(),
});

type Revert = z.infer<typeof revertSchema>;

const withLineFeeds = (text: string): string => text.replaceAll("\r\n", "\n");

const wait = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, POLL_INTERVAL_MS);
    });
};

/** Merged, and not only on its way there: the host marks a pull request completed before the merge has run. */
export const isMerged = (pull: Pull): boolean => pull.status === "completed" && pull.mergeStatus !== "queued" && pull.mergeStatus !== "notSet";

const hasAutoComplete = (pull: Pull): boolean => pull.autoCompleteSetBy != null && !sameId(pull.autoCompleteSetBy.id, NOBODY);

/** What the host's own test merge says. Whether the branch's policies are met is not in it. */
export const mergeStateOf = (pull: Pull): MergeState => {
    if (pull.status !== "active") {
        return "unknown";
    }

    if (pull.isDraft === true) {
        return "draft";
    }

    switch (pull.mergeStatus) {
        case "conflicts": {
            return "conflicting";
        }
        case "failure":
        case "rejectedByPolicy": {
            return "blocked";
        }
        case "succeeded": {
            return "clean";
        }
        default: {
            return "unknown";
        }
    }
};

const requireDescription = (body: string | undefined): void => {
    if (body !== undefined && body.length > DESCRIPTION_MAX_CHARS) {
        throw new HostApiError("The description is too long", 422, false, {
            detail: `A description on Azure DevOps is at most ${String(DESCRIPTION_MAX_CHARS)} characters.`,
        });
    }
};

export const createMergeCalls = (context: AzureContext, policies: AzurePolicies) => {
    const patchPull = async (request: HostRequest, ref: PullRequestRef, what: string, json: Record<string, unknown>): Promise<Pull> =>
        await context.write(request, context.pullPath(ref), pullSchema, what, { json, method: "PATCH" });

    const createPull = async (request: HostRequest, repo: string, json: Record<string, unknown>): Promise<Pull> =>
        await context.write(request, `${context.repoPath(repo)}/pullrequests`, pullSchema, "pull request", { json, method: "POST" });

    const urlOf = (pull: Pull): string => context.pullUrl(pull.repository.project.name, pull.repository.name, pull.pullRequestId);

    /** The open pull request from a branch of the repository itself: a fork may have a branch of the same name. */
    const findOpen = async (request: HostRequest, repo: string, sourceRefName: string, targetRefName?: string): Promise<Pull | undefined> => {
        const pulls = await context.list(request, `${context.repoPath(repo)}/pullrequests`, pullSchema, {
            query: {
                $top: 20,
                "searchCriteria.sourceRefName": sourceRefName,
                "searchCriteria.status": "active",
                ...(targetRefName !== undefined && { "searchCriteria.targetRefName": targetRefName }),
            },
        });

        return pulls.find((pull) => pull.forkSource == null && pull.sourceRefName === sourceRefName);
    };

    /**
     * Follows a merge the host accepted to its end. Still open with a merge that failed is a refusal with the host's reason; not
     * settled in time, or unreadable, may still become a merge.
     */
    const awaitMerge = async (request: HostRequest, ref: PullRequestRef, accepted: Pull, headSha: string): Promise<MergedPullRequest> => {
        let pull = accepted;
        let attempt = 0;

        while (!isMerged(pull)) {
            const state = mergeStateOf(pull);

            if (attempt > 0 && (state === "conflicting" || state === "blocked")) {
                throw new HostApiError("The host did not merge", 405, false, { detail: pull.mergeFailureMessage ?? undefined });
            }

            if (attempt >= POLL_ATTEMPTS) {
                throw unconfirmed("merge");
            }

            await wait();

            attempt += 1;
            pull = await context.readPull(request, ref).catch(() => {
                throw unconfirmed("merge");
            });
        }

        if (headOf(pull) !== headSha) {
            throw unconfirmed("merge");
        }

        return { sha: pull.lastMergeCommit?.commitId ?? null };
    };

    /** The host answers a second merge of the same head with a refusal: a merge another tab made is that merge done. */
    const alreadyMerged = async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<MergedPullRequest | undefined> => {
        try {
            const pull = await context.readPull(request, ref);

            return isMerged(pull) && headOf(pull) === headSha ? { sha: pull.lastMergeCommit?.commitId ?? null } : undefined;
        } catch (error) {
            // A read the host refused says nothing of the merge; one it could not answer may hide it.
            if (error instanceof HostApiError && (error.rateLimited || error.status === 0 || error.status >= 500)) {
                throw unconfirmed("merge");
            }

            return undefined;
        }
    };

    const awaitRevert = async (request: HostRequest, repo: string, started: Revert): Promise<void> => {
        let revert = started;
        let attempt = 0;

        while (revert.status !== "completed") {
            if (revert.status === "failed" || revert.status === "abandoned") {
                throw new HostApiError("The host could not make the revert", 422, false, {
                    detail:
                        revert.detailedStatus?.failureMessage ??
                        (revert.detailedStatus?.conflict === true ? "The revert conflicts with later changes. Revert it by hand." : undefined),
                });
            }

            if (attempt >= POLL_ATTEMPTS) {
                throw unconfirmed("revert");
            }

            await wait();

            attempt += 1;
            revert = await context.read(request, `${context.repoPath(repo)}/reverts/${String(revert.revertId)}`, revertSchema).catch(() => {
                throw unconfirmed("revert");
            });
        }
    };

    /** A revert of this pull request the host already ran into `generatedRefName`, by an attempt whose answer was lost. */
    const findRevert = async (request: HostRequest, ref: PullRequestRef, generatedRefName: string): Promise<Revert | undefined> => {
        try {
            const revert = await context.read(request, `${context.repoPath(ref.repository)}/reverts`, revertSchema, { query: { refName: generatedRefName } });

            return revert.parameters?.source?.pullRequestId === ref.number && revert.status !== "failed" && revert.status !== "abandoned" ? revert : undefined;
        } catch (error) {
            if (error instanceof HostApiError && !error.rateLimited && [400, 404].includes(error.status)) {
                return undefined;
            }

            throw error;
        }
    };

    return {
        createPullRequest: async (request: HostRequest, input: CreatePullRequestInput): Promise<CreatedPullRequest> => {
            const [sourceRefName, targetRefName] = [refOf(input.head), refOf(input.base)];

            if (sourceRefName === undefined || targetRefName === undefined) {
                throw new HostApiError("Not a branch this can open a pull request from", 404);
            }

            requireDescription(input.body);

            return { url: urlOf(await createPull(request, input.repository, { description: input.body, sourceRefName, targetRefName, title: input.title })) };
        },
        editPullRequest: async (request: HostRequest, ref: PullRequestRef, edit: PullRequestEdit, beforeWrite?: () => Promise<void>): Promise<void> => {
            const title = edit.title?.trim();

            requireDescription(edit.body);

            if (edit.body !== undefined && edit.bodyAtRead !== undefined) {
                const current = await context.readPull(request, ref);

                if (withLineFeeds(current.description ?? "") !== withLineFeeds(edit.bodyAtRead)) {
                    throw new HostApiError("The description changed since it was read", 409, false, { detail: DESCRIPTION_CHANGED_REASON });
                }
            }

            await beforeWrite?.();

            const pull = await patchPull(request, ref, "edit", {
                ...(title !== undefined && { title }),
                ...(edit.body !== undefined && { description: edit.body }),
            });

            if (
                (title !== undefined && pull.title.trim() !== title) ||
                (edit.body !== undefined && withLineFeeds(pull.description ?? "") !== withLineFeeds(edit.body))
            ) {
                throw unconfirmed("edit");
            }
        },
        findOpenPullRequest: async (request: HostRequest, input: { head: string; repository: string }): Promise<CreatedPullRequest | undefined> => {
            const sourceRefName = refOf(input.head);
            const pull = sourceRefName === undefined ? undefined : await findOpen(request, input.repository, sourceRefName);

            return pull === undefined ? undefined : { url: urlOf(pull) };
        },
        getMergeStatus: async (request: HostRequest, ref: PullRequestRef): Promise<MergeStatus> => {
            const pull = await context.readPull(request, ref);
            const [evaluations, strategies] = await Promise.all([policies.listEvaluations(request, pull), policies.listMergeStrategies(request, pull)]);
            const state = mergeStateOf(pull);
            const unmet = evaluations.filter((evaluation) => evaluation.status !== "approved");
            const isBlocked = unmet.some((evaluation) => evaluation.configuration.isBlocking);
            const hasFailed = unmet.some((evaluation) => evaluation.status === "rejected" || evaluation.status === "broken");
            const judged = isBlocked ? "blocked" : "unstable";

            return {
                autoMergeAllowed: pull.status === "active" && pull.isDraft !== true,
                autoMergeEnabled: hasAutoComplete(pull),
                // Every policy has to allow a method. The oldest kind only says that a squash is asked for.
                methods: (Object.keys(STRATEGIES) as MergeMethod[]).filter((method) =>
                    strategies.every((settings) =>
                        settings["useSquashMerge"] === undefined
                            ? settings[STRATEGIES[method].allowed] === true
                            : settings["useSquashMerge"] !== true || method === "squash",
                    ),
                ),
                stack: null,
                state: state === "clean" && (isBlocked || hasFailed) ? judged : state,
            };
        },
        mergePullRequest: async (
            request: HostRequest,
            ref: PullRequestRef,
            { headSha, method }: MergeRequest,
            beforeWrite?: () => Promise<void>,
        ): Promise<MergedPullRequest> => {
            requireSha(headSha);
            await beforeWrite?.();

            let accepted: Pull;

            try {
                accepted = await withReason(
                    async () =>
                        await patchPull(request, ref, "merge", {
                            completionOptions: { bypassPolicy: false, mergeStrategy: STRATEGIES[method].name },
                            // The host refuses the merge when the source branch is no longer at this commit.
                            lastMergeSourceCommit: { commitId: headSha },
                            status: "completed",
                        }),
                );
            } catch (error) {
                if (error instanceof HostApiError && !error.rateLimited && [400, 405, 409].includes(error.status)) {
                    const done = await alreadyMerged(request, ref, headSha);

                    if (done) {
                        return done;
                    }
                }

                throw error;
            }

            return await awaitMerge(request, ref, accepted, headSha);
        },
        revertPullRequest: async (request: HostRequest, ref: PullRequestRef, revert: PullRequestEdit): Promise<RevertPullRequestResult> => {
            requireDescription(revert.body);

            const pull = await context.readPull(request, ref);

            if (!isMerged(pull)) {
                throw new HostApiError("Not merged", 422, false, { detail: "Only a merged pull request can be reverted." });
            }

            // Named after the pull request and its merge, so a second try finds what the first one made.
            const generatedRefName = `refs/heads/revert-${String(ref.number)}-${(pull.lastMergeCommit?.commitId ?? headOf(pull)).slice(0, 8)}`;
            const result = (opened: Pull): RevertPullRequestResult => {
                return { number: opened.pullRequestId, repository: ref.repository, url: urlOf(opened) };
            };
            const open = await findOpen(request, ref.repository, generatedRefName, pull.targetRefName);

            if (open !== undefined) {
                return result(open);
            }

            const started =
                (await findRevert(request, ref, generatedRefName)) ??
                (await context.write(request, `${context.repoPath(ref.repository)}/reverts`, revertSchema, "revert", {
                    json: {
                        generatedRefName,
                        ontoRefName: pull.targetRefName,
                        repository: { id: pull.repository.id },
                        source: { pullRequestId: ref.number },
                    },
                    method: "POST",
                }));

            await awaitRevert(request, ref.repository, started);

            return result(
                await createPull(request, ref.repository, {
                    description: revert.body ?? `Reverts pull request ${String(ref.number)}, which was merged into ${branchOf(pull.targetRefName)}.`,
                    sourceRefName: generatedRefName,
                    targetRefName: pull.targetRefName,
                    title: revert.title ?? `Revert "${pull.title}"`,
                }),
            );
        },
        setAutoMerge: async (
            request: HostRequest,
            ref: PullRequestRef,
            enabled: boolean,
            method: MergeMethod,
            headSha: string,
            beforeWrite?: () => Promise<void>,
        ): Promise<void> => {
            const me = enabled ? await context.readMe(request) : undefined;

            // The host takes no commit for this, so the head is compared here: a later push is still merged with the rest.
            if (enabled && headOf(await context.readPull(request, ref)) !== requireSha(headSha)) {
                throw new HostApiError("The pull request moved on", 409, false, { detail: "New changes were pushed since you looked. Reload and try again." });
            }

            await beforeWrite?.();

            const pull = await patchPull(request, ref, "auto-complete change", {
                autoCompleteSetBy: { id: me?.id ?? NOBODY },
                ...(enabled && { completionOptions: { bypassPolicy: false, mergeStrategy: STRATEGIES[method].name } }),
            });

            // With nothing left to wait for the host merges at once, and then says so instead.
            if (hasAutoComplete(pull) !== enabled && pull.status !== "completed") {
                throw new HostApiError("The host did not confirm the auto-complete change", 0);
            }
        },
    };
};
