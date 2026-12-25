/**
 * The column validators of Develop's tables, declared once: `schema.ts` builds the
 * `reviewDrafts`, `sourceControlConnections`, `viewedFileMarks` and `watchedRepositories` tables from them and the procedures reuse them for outputs.
 *
 * Inline `v.union(...)` / `v.object({...})` literals only: codegen resolves an
 * inline validator expression, not one built by a call or a spread const.
 */
import { v } from "lunorash/server";

export const vReviewVerdict = v.union(v.literal("approve"), v.literal("comment"), v.literal("request_changes"));

export const vDiffSide = v.union(v.literal("new"), v.literal("old"));

/** One line comment waiting for the review to be submitted. `startLine` is `null` for a single line. */
export const vDraftComment = v.object({
    body: v.string(),
    createdAt: v.number(),
    id: v.string(),
    line: v.number(),
    path: v.string(),
    side: v.union(v.literal("new"), v.literal("old")),
    startLine: v.union(v.number(), v.null()),
});

/** A pull request that asks the user for a review, as a watched repository's cached list keeps it. */
export const vCachedRequest = v.object({
    authorLogin: v.string(),
    number: v.number(),
    title: v.string(),
    updatedAt: v.number(),
    url: v.string(),
});

/** A file marked viewed: the head it was marked at, and what names its content there. */
export const vViewedMark = v.object({ headSha: v.string(), path: v.string(), version: v.string() });

/** One comment as a driver reads it: every key it sends is declared, since `.output()` refuses any other. */
export const vThreadComment = v.object({
    authorLogin: v.string(),
    body: v.string(),
    bodyTruncated: v.optional(v.literal(true)),
    canEdit: v.optional(v.boolean()),
    createdAt: v.number(),
    id: v.string(),
    isBot: v.optional(v.literal(true)),
    url: v.optional(v.string()),
});

/** How a host's text reads (`types.ts#HostTextRules`). */
export const vTextRules = v.object({
    lineBreaks: v.boolean(),
    references: v.object({
        commit: v.union(v.string(), v.null()),
        numbers: v.array(v.object({ prefix: v.union(v.literal("!"), v.literal("#")), url: v.string() })),
        person: v.union(v.string(), v.null()),
    }),
    uploads: v.object({ prefixes: v.array(v.string()), root: v.union(v.string(), v.null()) }),
});

/** The host's word for the change (`types.ts#HostView`). */
export const vRequestNoun = v.union(v.literal("merge request"), v.literal("pull request"));

/** How git reaches a pull request (`types.ts#HostCheckout`), and what its repository is cloned from. */
export const vCheckout = v.object({
    cli: v.object({ name: v.union(v.literal("az"), v.literal("gh"), v.literal("glab")), repository: v.string(), server: v.string() }),
    headRef: v.union(v.string(), v.null()),
    remotes: v.object({ https: v.array(v.string()), ssh: v.array(v.object({ host: v.string(), path: v.string() })) }),
});

/** The hosts a person connects with an access token of their own (`host-connections.ts`). */
export const vConnectedHostKind = v.union(v.literal("azure"), v.literal("gitlab"));

/** How the last poll of a watched repository ended: `ok` (including a 304), or what a person can act on. */
export const vPollStatus = v.union(
    v.literal("ok"),
    v.literal("forbidden"),
    v.literal("host_error"),
    v.literal("needs_reconnect"),
    v.literal("not_connected"),
    v.literal("not_found"),
    v.literal("rate_limited"),
);

export const vFailedStatus = v.union(
    v.literal("forbidden"),
    v.literal("host_error"),
    v.literal("needs_reconnect"),
    v.literal("not_connected"),
    v.literal("not_found"),
    v.literal("rate_limited"),
);

/** What a person can act on when a host call does not succeed. */
export const vFailed = v.object({ status: vFailedStatus });

/**
 * A refused read that says which account it was made under, as a page that succeeded does: a page cannot tell from the refusal alone
 * whether it was the account it is showing that was refused, or the one whose sign-in the server still held.
 */
export const vReadFailed = v.object({ readAs: v.optional(v.string()), status: vFailedStatus });

/** A write failed in a way a read cannot: the host refused it, or may have taken it without telling us. */
export const vWriteFailed = v.union(
    vFailed,
    v.object({ reason: v.union(v.string(), v.null()), status: v.literal("rejected") }),
    v.object({ status: v.literal("unconfirmed") }),
);

export const vMergeMethod = v.union(v.literal("merge"), v.literal("rebase"), v.literal("squash"));

/** One pull request of a stack; its title is untrusted text. */
export const vStackMember = v.object({
    draft: v.boolean(),
    headSha: v.string(),
    number: v.number(),
    state: v.union(v.literal("closed"), v.literal("merged"), v.literal("open")),
    title: v.string(),
});

/** A stack, every member from the bottom up, with the base branch and the commit it stood at. */
export const vPullRequestStack = v.object({ baseBranch: v.string(), baseSha: v.string(), members: v.array(vStackMember), number: v.number() });

/** Why a confirmed stack merge was refused before anything was sent (`stack-merge.ts#StackChange`). */
export const vStackChange = v.union(
    v.literal("base_moved"),
    v.literal("closed_below"),
    v.literal("draft"),
    v.literal("head_moved"),
    v.literal("membership"),
    v.literal("not_member"),
    v.literal("not_open"),
    v.literal("not_stacked"),
    v.literal("too_many"),
);

/** Where a background merge stands: `merged` only once the host says so; `enqueued` is final and is not a merge. */
export const vBackgroundMergeOutcome = v.union(
    v.object({ status: v.literal("pending"), uuid: v.string() }),
    v.object({ status: v.literal("merged") }),
    v.object({ status: v.literal("enqueued") }),
    v.object({ reason: v.union(v.string(), v.null()), status: v.literal("failed") }),
);

// ─── Guides ─────────────────────────────────────────────────────────────────

export const vGuideStatus = v.union(v.literal("failed"), v.literal("generating"), v.literal("ready"));

export const vGuideSource = v.union(v.literal("cloud"), v.literal("host"));

/** Why a guide did not finish; a code the page words, never the model's or the host's own text. */
export const vGuideFailure = v.union(
    v.literal("abandoned"),
    v.literal("head_moved"),
    v.literal("host_error"),
    v.literal("model_error"),
    v.literal("no_answer"),
    v.literal("not_connected"),
    v.literal("quota"),
    v.literal("too_large"),
);

/** A place to read: lines of a file, on one side of the diff. */
export const vGuideRange = v.object({ end: v.number(), side: v.union(v.literal("new"), v.literal("old")), start: v.number() });

export const vGuideStop = v.object({
    explanation: v.string(),
    files: v.array(v.object({ path: v.string(), ranges: v.array(vGuideRange) })),
    id: v.string(),
    kind: v.union(v.literal("core"), v.literal("dependent"), v.literal("mechanical"), v.literal("uncovered")),
    title: v.string(),
});

/** What the guide suggests doing. Only `comment` can be applied, and applying it writes the review DRAFT, not the host. */
export const vGuideProposal = v.union(
    v.object({
        body: v.string(),
        id: v.string(),
        kind: v.literal("comment"),
        line: v.number(),
        path: v.string(),
        side: v.union(v.literal("new"), v.literal("old")),
        startLine: v.union(v.number(), v.null()),
        status: v.union(v.literal("applied"), v.literal("dismissed"), v.literal("proposed")),
    }),
    v.object({
        id: v.string(),
        kind: v.literal("label"),
        name: v.string(),
        reason: v.string(),
        status: v.union(v.literal("applied"), v.literal("dismissed"), v.literal("proposed")),
    }),
);
