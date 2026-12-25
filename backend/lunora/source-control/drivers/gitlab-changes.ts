/**
 * Changing a merge request on GitLab: opening one, its title and description, its labels and reviewers, whether maintainers may push
 * to a fork's branch, and a new one that takes a merged one back. Descriptions go out as plain text (`plainText`): GitLab would run a line such as `/merge` in one.
 */
import z from "zod/v4";

import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import type { PullRequestRef } from "../types";
import { DESCRIPTION_CHANGED_REASON } from "../types";
import type { GitlabHost, MergeRequest } from "./gitlab-host";
import {
    byId,
    GITLAB_PAGE_SIZE,
    hasNextPage,
    isSameText,
    plainText,
    projectPathOf,
    readable,
    readList,
    readWritten,
    refused,
    unconfirmed,
    userSchema,
} from "./gitlab-host";
import type { GitlabReviewer } from "./gitlab-review";
import { BODY_MAX_CHARS, BODY_TOO_LONG_REASON } from "./shared";

/** Reviewers one call may add: ours. GitLab takes 200 on a merge request, and one only on its free tier. */
export const GITLAB_MAX_REVIEWERS_PER_CALL = 15;

/** Pages of merge requests with one source branch that are searched: every fork may have a branch of that name. */
const MAX_BRANCH_PAGES = 10;

/** GitLab's rule for a username: no dash first, no dot or `.git` last. */
const USERNAME = /^\w$|^[\w.][\w.-]{0,253}[\w-]$/u;
const RESERVED_ENDING = /\.(?:atom|git)$/iu;

const reviewersSchema = z.array(userSchema);

const createdSchema = z.object({ iid: z.int().positive(), web_url: z.string().nullable().optional() });
const openSchema = createdSchema.extend({ source_project_id: z.int().nullable(), target_project_id: z.int() });
const editedSchema = z.object({ description: z.string().nullable(), title: z.string() });

const REVIEWERS_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { allowsMultipleReviewers } }`;
const SET_REVIEWERS_MUTATION = `mutation ($input: MergeRequestSetReviewersInput!) { mergeRequestSetReviewers(input: $input) { errors } }`;
const COMMIT_COUNT_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { commitCount } }`;

const allowsSchema = z.object({ mergeRequest: z.object({ allowsMultipleReviewers: z.boolean() }).nullable() });
const setReviewersSchema = z.object({ mergeRequestSetReviewers: z.object({ errors: z.array(z.string()) }).nullable() });
const commitCountSchema = z.object({ mergeRequest: z.object({ commitCount: z.number().nullable() }).nullable() });

interface OpenedMergeRequest {
    number: number;
    url: string;
}

interface NewMergeRequest {
    description: string;
    source: string;
    target: string;
    title: string;
}

type GitlabChanges = Required<
    Pick<
        HostDriver,
        | "changeLabelsAndReviewers"
        | "createPullRequest"
        | "editPullRequest"
        | "findOpenPullRequest"
        | "isReviewerLogin"
        | "requestReviewers"
        | "revertPullRequest"
        | "setMaintainerEdits"
    >
>;

export const gitlabChanges = (host: GitlabHost, listReviewers: (request: HostRequest, ref: PullRequestRef) => Promise<GitlabReviewer[]>): GitlabChanges => {
    const isReviewerLogin = (login: string): boolean => USERNAME.test(login) && !RESERVED_ENDING.test(login);

    const openedOf = (repo: string, { iid, web_url: url }: z.infer<typeof createdSchema>): OpenedMergeRequest => {
        return { number: iid, url: host.webUrl(url) ?? host.pullRequestUrl({ number: iid, repository: repo }) };
    };

    const open = async (request: HostRequest, repo: string, wanted: NewMergeRequest): Promise<OpenedMergeRequest> => {
        const response = await host.write(request, `${host.projectPath(repo)}/merge_requests`, {
            json: {
                description: plainText(wanted.description),
                source_branch: wanted.source,
                target_branch: wanted.target,
                title: wanted.title,
            },
            method: "POST",
        });

        return openedOf(repo, await readWritten(response, createdSchema, "the merge request"));
    };

    /** The open merge request from a branch of the project itself: a fork's branch may have the same name. */
    const findOpen = async (request: HostRequest, repo: string, branch: string): Promise<OpenedMergeRequest | undefined> => {
        for (let page = 1; page <= MAX_BRANCH_PAGES; page += 1) {
            const response = await request(`${host.projectPath(repo)}/merge_requests`, {
                query: { page, per_page: GITLAB_PAGE_SIZE, source_branch: branch, state: "opened" },
            });
            const found = readable(openSchema, await readList(response)).find((entry) => entry.source_project_id === entry.target_project_id);

            if (found) {
                return openedOf(repo, found);
            }

            if (!hasNextPage(response)) {
                break;
            }
        }

        return undefined;
    };

    /** The commit to take back: the merge's own, or the squashed one. A fast-forward made neither, so only a single commit can be. */
    const revertedCommitOf = async (request: HostRequest, mergeRequest: MergeRequest): Promise<string> => {
        const own = mergeRequest.merge_commit_sha ?? mergeRequest.squash_commit_sha;

        if (own != null) {
            return own;
        }

        const { mergeRequest: counted } = await host.askGraphql(request, COMMIT_COUNT_QUERY, byId(mergeRequest), commitCountSchema);

        if (counted?.commitCount !== 1 || mergeRequest.sha === null) {
            throw refused("This merge request was merged without a merge commit, so its commits have to be reverted one by one.");
        }

        return mergeRequest.sha;
    };

    /**
     * Makes the branch of a revert, or takes up the one an earlier try left when its answer was lost; answers whether the revert is on
     * it already. The name is ours, but anything else on the branch is somebody's work and stays.
     */
    const prepareRevertBranch = async (request: HostRequest, project: string, branch: string, mergeRequest: MergeRequest, sha: string): Promise<boolean> => {
        try {
            const json = { branch, ref: mergeRequest.target_branch };

            await discard(await host.write(request, `${project}/repository/branches`, { json, method: "POST" }));

            return false;
        } catch (error) {
            if (!(error instanceof HostApiError) || error.detail?.includes("already exists") !== true) {
                throw error;
            }
        }

        const ahead = await request(`${project}/repository/commits`, { query: { per_page: 2, ref_name: `${mergeRequest.target_branch}..${branch}` } });
        const messages = parse(z.array(z.object({ message: z.string() })), await readJson(ahead)).map(({ message }) => message.split("\n"));

        if (messages.length === 0) {
            return false;
        }

        // GitLab's own words in a revert, which name the merge request when it finds one for the commit.
        const marks = new Set([`This reverts commit ${sha}`, `This reverts merge request !${String(mergeRequest.iid)}`]);

        if (messages.length === 1 && messages[0]?.some((line) => marks.has(line)) === true) {
            return true;
        }

        throw refused(`The branch ${branch} already exists and holds other commits. Delete or rename it on GitLab, then revert again.`);
    };

    /** Where one reviewer is the limit, GitLab keeps the first and says nothing about the rest. */
    const requireRoomFor = async (request: HostRequest, mergeRequest: MergeRequest, count: number): Promise<void> => {
        if (count <= 1) {
            return;
        }

        const { mergeRequest: found } = await host.askGraphql(request, REVIEWERS_QUERY, byId(mergeRequest), allowsSchema);

        if (found?.allowsMultipleReviewers !== true) {
            throw refused("This GitLab project allows one reviewer on a merge request.");
        }
    };

    /** GitLab makes up a label it does not know, so a name is looked up first: a typo would stay in the project for everyone. */
    const requireLabel = async (request: HostRequest, repo: string, label: string): Promise<void> => {
        try {
            await discard(await request(`${host.projectPath(repo)}/labels/${encodeURIComponent(label)}`));
        } catch (error) {
            throw error instanceof HostApiError && error.status === 404 ? refused(`This project has no label "${label}".`) : error;
        }
    };

    const findUser = async (request: HostRequest, login: string): Promise<number> => {
        const found = parse(reviewersSchema, await readJson(await request(`${host.api}/users`, { query: { username: login } })));
        const user = found.find(({ username }) => username.toLowerCase() === login.toLowerCase());

        if (user === undefined) {
            throw refused(`GitLab knows no user "${login}".`);
        }

        return user.id;
    };

    return {
        changeLabelsAndReviewers: async (request, ref, change) => {
            const { addLabels, addReviewers, removeLabels, removeReviewers } = change;

            // The call takes names in one text, parted by commas; no label can hold one.
            if ([...addLabels, ...removeLabels].some((label) => label.includes(","))) {
                throw refused("A GitLab label has no comma in its name.");
            }

            const path = host.mergeRequestPath(ref);
            const [mergeRequest] = await Promise.all([
                host.readMergeRequest(request, ref),
                ...addLabels.map(async (label) => await requireLabel(request, ref.repository, label)),
            ]);
            const removed = new Set(removeReviewers.map((login) => login.toLowerCase()));
            const before = mergeRequest.reviewers ?? [];
            const present = new Set(before.map(({ username }) => username.toLowerCase()));
            const added = await Promise.all(
                addReviewers.filter((login) => !present.has(login.toLowerCase())).map(async (login) => await findUser(request, login)),
            );
            const reviewerIds = [...before.filter(({ username }) => !removed.has(username.toLowerCase())).map(({ id }) => id), ...added];

            await requireRoomFor(request, mergeRequest, added.length === 0 ? 0 : reviewerIds.length);
            await discard(
                await host.write(request, path, {
                    json: {
                        ...(addLabels.length > 0 && { add_labels: addLabels.join(",") }),
                        ...(removeLabels.length > 0 && { remove_labels: removeLabels.join(",") }),
                        // The whole list, and 0 for none.
                        ...(addReviewers.length + removeReviewers.length > 0 && { reviewer_ids: reviewerIds.length === 0 ? [0] : reviewerIds }),
                    },
                    method: "PUT",
                }),
            );

            const after = await host.readMergeRequest(request, ref).catch(() => {
                throw unconfirmed("The host took the change, but it could not be read again");
            });

            return { labels: after.labels ?? [], reviewers: (after.reviewers ?? []).map(({ username }) => username) };
        },
        createPullRequest: async (request, input) => {
            const { url } = await open(request, input.repository, { description: input.body, source: input.head, target: input.base, title: input.title });

            return { url };
        },
        editPullRequest: async (request, ref, edit, beforeWrite) => {
            const title = edit.title?.trim();
            const body = edit.body === undefined ? undefined : plainText(edit.body);

            if (body !== undefined) {
                const mergeRequest = await host.readMergeRequest(request, ref);
                const current = mergeRequest.description ?? "";

                // A reader is given a long description cut short: an edit built on that would drop the rest.
                if (current.length > BODY_MAX_CHARS) {
                    throw refused(BODY_TOO_LONG_REASON);
                }

                if (edit.bodyAtRead !== undefined && !isSameText(current, edit.bodyAtRead)) {
                    throw refused(DESCRIPTION_CHANGED_REASON, 409);
                }
            }

            await beforeWrite?.();

            const response = await host.write(request, host.mergeRequestPath(ref), {
                json: { ...(title !== undefined && { title }), ...(body !== undefined && { description: body }) },
                method: "PUT",
            });
            const kept = await readWritten(response, editedSchema, "the edit");

            if ((title !== undefined && kept.title.trim() !== title) || (body !== undefined && !isSameText(kept.description ?? "", body))) {
                throw unconfirmed("The host did not confirm the edit");
            }
        },
        findOpenPullRequest: async (request, { head, repository }) => {
            const found = await findOpen(request, repository, head);

            return found && { url: found.url };
        },
        isReviewerLogin,
        requestReviewers: async (request, ref, logins) => {
            if (logins.length === 0 || logins.length > GITLAB_MAX_REVIEWERS_PER_CALL || logins.some((login) => !isReviewerLogin(login))) {
                throw new HostApiError("Not a list of logins", 422);
            }

            const [mergeRequest, before] = await Promise.all([host.readMergeRequest(request, ref), listReviewers(request, ref)]);
            const missingFrom = (reviewers: GitlabReviewer[]): string[] => {
                const present = new Set(reviewers.map(({ user }) => user.username.toLowerCase()));

                return logins.filter((login) => !present.has(login.toLowerCase()));
            };
            const wanted = missingFrom(before);

            if (wanted.length === 0) {
                return;
            }

            await requireRoomFor(request, mergeRequest, before.length + wanted.length);

            const input = { iid: String(ref.number), operationMode: "APPEND", projectPath: projectPathOf(mergeRequest), reviewerUsernames: wanted };
            const { mergeRequestSetReviewers: set } = await host.mutate(request, SET_REVIEWERS_MUTATION, { input }, setReviewersSchema);

            if (set === null) {
                throw unconfirmed("The host did not confirm the reviewers");
            }

            const after = await listReviewers(request, ref).catch(() => {
                throw unconfirmed("The host took the reviewers, but they could not be read again");
            });
            const missing = missingFrom(after);

            // A name it does not know, or a person who may not review here, is passed over; older servers do not say so.
            if (missing.length > 0) {
                throw refused(set.errors[0] ?? `GitLab did not add ${missing.join(", ")}: no such user, or not one who can review here.`);
            }
        },
        revertPullRequest: async (request, ref, revert) => {
            const mergeRequest = await host.readMergeRequest(request, ref);

            if (mergeRequest.state !== "merged") {
                throw refused("Only a merged merge request can be reverted.");
            }

            const sha = await revertedCommitOf(request, mergeRequest);
            const project = host.projectPath(ref.repository);
            const branch = `revert-${String(ref.number)}-${sha.slice(0, 8)}`;
            const branchPath = `${project}/repository/branches/${encodeURIComponent(branch)}`;

            // A revert whose answer was lost is found by its branch, instead of being made twice.
            const existing = await findOpen(request, ref.repository, branch);

            if (existing) {
                return { ...existing, repository: ref.repository };
            }

            const isReverted = await prepareRevertBranch(request, project, branch, mergeRequest, sha);

            try {
                if (!isReverted) {
                    await discard(await host.write(request, `${project}/repository/commits/${sha}/revert`, { json: { branch }, method: "POST" }));
                }

                const opened = await open(request, ref.repository, {
                    description: revert.body ?? `This reverts merge request !${String(ref.number)}`,
                    source: branch,
                    target: mergeRequest.target_branch,
                    title: revert.title ?? `Revert "${mergeRequest.title}"`,
                });

                return { ...opened, repository: ref.repository };
            } catch (error) {
                // A lost answer may hide the merge request, which needs its branch. After a refusal nothing does.
                if (error instanceof HostApiError && (error.unconfirmed || error.status >= 500)) {
                    const opened = await findOpen(request, ref.repository, branch).catch(() => undefined);

                    if (opened) {
                        return { ...opened, repository: ref.repository };
                    }
                } else {
                    await request(branchPath, { method: "DELETE" })
                        .then(discard)
                        .catch(() => undefined);
                }

                throw error;
            }
        },
        setMaintainerEdits: async (request, ref, allowed) => {
            const response = await host.write(request, host.mergeRequestPath(ref), { json: { allow_collaboration: allowed }, method: "PUT" });
            const { allow_collaboration: kept } = await readWritten(
                response,
                z.object({ allow_collaboration: z.boolean().nullable().optional() }),
                "the change",
            );

            // GitLab passes over it for a branch of the project itself, and for someone who may not push to the fork.
            if ((kept ?? false) !== allowed) {
                throw refused("GitLab did not change who may push to this branch. Only someone who can push to the fork may.");
            }
        },
    };
};
