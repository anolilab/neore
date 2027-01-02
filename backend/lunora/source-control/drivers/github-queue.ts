/**
 * What the review queue orders GitHub pull requests by, for a whole list in ONE GraphQL search. The query text is a constant; the
 * search string (the section's `inboxQuery`) and the login travel as variables. An entry the account cannot see, or one that does not
 * read as a pull request, is left out, and a value GitHub did not give reads as "not known", never as a good answer.
 */
import z from "zod/v4";

import { graphqlRequest } from "../graphql";
import type { HostRequest } from "../origin-fetch";
import type { MergeState, QueueCheckState, QueueFact } from "../types";

/** The first 50 of a section: what the queue shows at once. */
const QUEUE_PAGE_SIZE = 50;

const QUEUE_QUERY = `query QueueFacts($query: String!, $login: String!) {
  search(query: $query, type: ISSUE, first: ${String(QUEUE_PAGE_SIZE)}) {
    nodes {
      ... on PullRequest {
        number
        repository { nameWithOwner }
        changedFiles
        reviewDecision
        mergeStateStatus
        headRefOid
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 30) {
          nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } }
        }
        reviews(last: 5, author: $login, states: [APPROVED, CHANGES_REQUESTED, COMMENTED]) {
          nodes { state commit { oid } }
        }
      }
    }
  }
}`;

const nodeSchema = z.object({
    changedFiles: z.number().nullish(),
    commits: z
        .object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullish() }).nullish() }).nullable()) })
        .nullish(),
    headRefOid: z.string().nullish(),
    mergeStateStatus: z.string().nullish(),
    number: z.int(),
    repository: z.object({ nameWithOwner: z.string() }),
    reviewDecision: z.string().nullish(),
    reviews: z.object({ nodes: z.array(z.object({ commit: z.object({ oid: z.string() }).nullish(), state: z.string() }).nullable()) }).nullish(),
    timelineItems: z
        .object({
            nodes: z.array(z.object({ createdAt: z.string().optional(), requestedReviewer: z.object({ login: z.string().optional() }).nullish() }).nullable()),
        })
        .nullish(),
});

const dataSchema = z.object({ search: z.object({ nodes: z.array(z.unknown().nullable()) }) });

const MERGE_STATE: Record<string, MergeState> = {
    BEHIND: "behind",
    BLOCKED: "blocked",
    CLEAN: "clean",
    DIRTY: "conflicting",
    DRAFT: "draft",
    HAS_HOOKS: "clean",
    UNSTABLE: "unstable",
};

const DECISION: Record<string, NonNullable<QueueFact["decision"]>> = {
    APPROVED: "approved",
    CHANGES_REQUESTED: "changes_requested",
    REVIEW_REQUIRED: "review_required",
};

const OWN_VERDICT: Record<string, NonNullable<QueueFact["ownVerdict"]>["state"]> = {
    APPROVED: "approved",
    CHANGES_REQUESTED: "changes_requested",
    COMMENTED: "commented",
};

/** A commit with no rollup has no checks. A rollup state this does not know is not guessed at. */
const checksOf = (node: z.infer<typeof nodeSchema>): QueueCheckState => {
    const commit = node.commits?.nodes.at(-1)?.commit;

    if (commit === undefined || commit === null) {
        return "unknown";
    }

    switch (commit.statusCheckRollup?.state) {
        case "ERROR":
        case "FAILURE": {
            return "failing";
        }
        case "EXPECTED":
        case "PENDING": {
            return "pending";
        }
        case null:
        case undefined: {
            return "none";
        }
        case "SUCCESS": {
            return "passing";
        }
        default: {
            return "unknown";
        }
    }
};

/** When the newest request that names `login` itself was made: a team's request has no login, and reads as not told. */
const askedAtOf = (node: z.infer<typeof nodeSchema>, login: string): number | null => {
    let newest: number | null = null;

    const events = node.timelineItems?.nodes ?? [];

    for (const event of events) {
        const at = event?.createdAt === undefined ? NaN : Date.parse(event.createdAt);

        if (event?.requestedReviewer?.login?.toLowerCase() === login.toLowerCase() && Number.isFinite(at) && (newest === null || at > newest)) {
            newest = at;
        }
    }

    return newest;
};

const factOf = (value: unknown, login: string): QueueFact | undefined => {
    const parsed = nodeSchema.safeParse(value);

    if (!parsed.success) {
        return undefined;
    }

    const node = parsed.data;
    const own = node.reviews?.nodes.findLast((review) => review !== null && review.state in OWN_VERDICT);

    return {
        askedAt: askedAtOf(node, login),
        changedFiles: node.changedFiles ?? null,
        checks: checksOf(node),
        decision: DECISION[node.reviewDecision ?? ""] ?? null,
        mergeState: MERGE_STATE[node.mergeStateStatus ?? ""] ?? "unknown",
        number: node.number,
        ownVerdict:
            own === undefined || own === null
                ? null
                : {
                      isForHead: node.headRefOid !== null && node.headRefOid !== undefined && own.commit?.oid === node.headRefOid,
                      state: OWN_VERDICT[own.state]!,
                  },
        repository: node.repository.nameWithOwner,
    };
};

export const readQueueFacts = async (request: HostRequest, search: string, login: string): Promise<QueueFact[]> => {
    const data = await graphqlRequest(request, QUEUE_QUERY, { login, query: search }, dataSchema, "/graphql", { skipForbiddenEntries: true });

    return data.search.nodes.map((node) => factOf(node, login)).filter((fact): fact is QueueFact => fact !== undefined);
};
