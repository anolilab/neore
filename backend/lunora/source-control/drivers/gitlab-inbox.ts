/** The lists of merge requests that are the signed-in user's: the inbox sections, and the review requests of one watched project. */
import z from "zod/v4";

import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type { InboxSection, PullRequestSummary } from "../types";
import type { GitlabHost } from "./gitlab-host";
import { GITLAB_PAGE_SIZE, hasNextPage, isProject, pageInfoSchema, readable, readList, totalOf, userSchema } from "./gitlab-host";
import { clampPage, toMs } from "./shared";

const INBOX_PAGE_SIZE = 30;
const MAX_INBOX_PAGE = 100;

const listedSchema = z.object({
    author: userSchema.nullable(),
    created_at: z.string(),
    detailed_merge_status: z.string().optional(),
    draft: z.boolean().optional(),
    id: z.int(),
    iid: z.int(),
    labels: z.array(z.string()).optional(),
    references: z.object({ full: z.string() }),
    title: z.string(),
    updated_at: z.string(),
    user_notes_count: z.number().optional(),
    web_url: z.string(),
});

type Listed = z.infer<typeof listedSchema>;

// `wip` is deprecated since 19.0 for `draft`, which older servers ignore: they would then list every merge request.
const SECTION_QUERY: Record<InboxSection, (login: string) => Record<string, string>> = {
    drafts: () => {
        return { scope: "created_by_me", wip: "yes" };
    },
    mine: () => {
        return { scope: "created_by_me" };
    },
    // By name, not the newer `reviews_for_me` scope, which older servers refuse.
    needsMyReview: (login) => {
        return { reviewer_username: login, scope: "all", wip: "no" };
    },
    readyToMerge: () => {
        return { scope: "created_by_me", wip: "no", with_merge_status_recheck: "true" };
    },
};

// A reviewer stays one on GitLab after their review; asking again sets them back to `UNREVIEWED`. The REST lists cannot tell the two
// apart, and give no reviewer's state.
const REVIEWED = "state: opened, draft: false, reviewStates: [APPROVED, REVIEWED, REQUESTED_CHANGES]";
const REVIEWED_QUERY = `query ($after: Time!, $before: Time!, $cursor: String) {
  currentUser {
    all: reviewRequestedMergeRequests(${REVIEWED}) { count }
    listed: reviewRequestedMergeRequests(${REVIEWED}, updatedAfter: $after, updatedBefore: $before, first: ${String(GITLAB_PAGE_SIZE)}, after: $cursor) { nodes { id } pageInfo { endCursor hasNextPage } }
  }
}`;

const reviewedSchema = z.object({
    currentUser: z
        .object({
            all: z.object({ count: z.number() }),
            listed: z.object({ nodes: z.array(z.object({ id: z.string() })), pageInfo: pageInfoSchema }),
        })
        .nullable(),
});

/** Pages of reviewed merge requests one read goes through: 1000 in the time the listed ones span. */
const MAX_REVIEWED_PAGES = 10;

/** The host rounds the times it sends, so the window that has to hold them is a little wider. */
const TIME_ROUNDING_MS = 1000;

type GitlabInbox = Pick<HostDriver, "listInbox" | "pollReviewRequests">;

export const gitlabInbox = (host: GitlabHost): GitlabInbox => {
    const toSummary = (item: Listed): PullRequestSummary[] => {
        const url = host.webUrl(item.web_url);
        const [project = ""] = item.references.full.split("!", 1);

        return url === null || !isProject(project)
            ? []
            : [
                  {
                      authorLogin: item.author?.username ?? "ghost",
                      commentCount: item.user_notes_count ?? 0,
                      createdAt: toMs(item.created_at),
                      draft: item.draft === true,
                      labels: item.labels ?? [],
                      number: item.iid,
                      repository: `${host.server}/${project}`,
                      title: item.title,
                      updatedAt: toMs(item.updated_at),
                      url,
                  },
              ];
    };

    /** The rows whose review the user still owes, and how many merge requests in all they have reviewed. A server that cannot say keeps every row. */
    const withoutReviewed = async (request: HostRequest, rows: Listed[]): Promise<{ owed: Listed[]; reviewed: number }> => {
        if (rows.length === 0) {
            return { owed: [], reviewed: 0 };
        }

        const times = rows.map((row) => toMs(row.updated_at));
        const window = {
            after: new Date(Math.min(...times) - TIME_ROUNDING_MS).toISOString(),
            before: new Date(Math.max(...times) + TIME_ROUNDING_MS).toISOString(),
        };

        try {
            const done = new Set<string | undefined>();
            let reviewed = 0;
            let cursor: string | null = null;

            // The window holds reviews of every project, so it can hold more than the rows it was made from.
            for (let page = 1; page <= MAX_REVIEWED_PAGES; page += 1) {
                const { currentUser }: z.infer<typeof reviewedSchema> = await host.askGraphql(request, REVIEWED_QUERY, { ...window, cursor }, reviewedSchema);
                const nodes = currentUser?.listed.nodes ?? [];

                for (const { id } of nodes) {
                    done.add(id.split("/").at(-1));
                }

                reviewed = currentUser?.all.count ?? 0;
                cursor = currentUser?.listed.pageInfo.hasNextPage === true ? currentUser.listed.pageInfo.endCursor : null;

                if (cursor === null) {
                    break;
                }
            }

            return { owed: rows.filter((row) => !done.has(String(row.id))), reviewed };
        } catch (error) {
            // An older server refuses the filter by review state.
            if (error instanceof HostApiError && error.status === 422) {
                return { owed: rows, reviewed: 0 };
            }

            throw error;
        }
    };

    return {
        listInbox: async (request, section, page) => {
            const current = clampPage(page, MAX_INBOX_PAGE);
            const isReady = section === "readyToMerge";
            // The list has no filter for this section, so a page is a full one of the host's, cut down to what can be merged.
            const perPage = isReady ? GITLAB_PAGE_SIZE : INBOX_PAGE_SIZE;
            const response = await request(`${host.api}/merge_requests`, {
                query: {
                    ...SECTION_QUERY[section](await host.readLogin(request)),
                    non_archived: "true",
                    order_by: "updated_at",
                    page: current,
                    per_page: perPage,
                    state: "opened",
                },
            });
            const values = await readList(response);
            const rows = readable(listedSchema, values);
            const hasMore = hasNextPage(response) && current < MAX_INBOX_PAGE;

            if (isReady) {
                const items = rows.filter((row) => row.detailed_merge_status === "mergeable").flatMap((row) => toSummary(row));

                // Counted as far as was read: one more stands for the pages that follow.
                return { hasMore, items, page: current, total: items.length + (hasMore ? 1 : 0) };
            }

            const total = totalOf(response, (current - 1) * perPage + values.length);
            const { owed, reviewed } = section === "needsMyReview" ? await withoutReviewed(request, rows) : { owed: rows, reviewed: 0 };
            const items = owed.flatMap((row) => toSummary(row));

            return { hasMore, items, page: current, total: Math.max(items.length, total - reviewed) };
        },
        pollReviewRequests: async (request, repo, known) => {
            // The login first, only when it is not stored: a poll that finds nothing new is then one request.
            const login = known.login ?? (await host.readLogin(request));
            const response = await request(`${host.projectPath(repo)}/merge_requests`, {
                ...(known.etag !== null && known.login !== null && { ifNoneMatch: known.etag }),
                query: { order_by: "updated_at", per_page: GITLAB_PAGE_SIZE, reviewer_username: login, state: "opened", wip: "no" },
            });

            if (response.status === 304) {
                return { status: "not_modified" };
            }

            const { owed } = await withoutReviewed(request, readable(listedSchema, await readList(response)));

            return {
                etag: response.headers.get("etag"),
                login,
                requested: owed
                    .flatMap((row) => toSummary(row))
                    .map((summary) => {
                        return { ...summary, repository: repo };
                    }),
                status: "changed",
            };
        },
    };
};
