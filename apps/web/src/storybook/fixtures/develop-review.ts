import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { http, HttpResponse } from "msw";

import env from "@/lib/env";

import { ago, DAY, HOUR, MINUTE } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora } from "../lunora";
import { getActivePersona, sessionFor } from "../session";
import { developFixtures } from "./workspace";

const supported = { degradation: "none", supported: true } as const;

/** A Git host that offers every read and write the pull request view has a place for. */
const HOST = {
    capabilities: {
        groups: {
            checks: { approveRuns: supported, requiredState: supported, rerun: supported },
            freshness: { conditionalPolling: supported, webhooks: supported },
            inbox: { drafts: supported, mine: supported, needsMyReview: supported, readyToMerge: supported },
            labels: { edit: supported },
            merge: { auto: supported, deleteSourceBranch: supported, now: supported, squashMessage: supported, stack: supported },
            pullRequest: {
                checks: supported,
                commits: supported,
                conversation: supported,
                description: supported,
                diff: supported,
                edit: supported,
                fileText: supported,
                files: supported,
                guide: supported,
                maintainerEdits: supported,
                media: supported,
            },
            review: {
                batchedSubmit: supported,
                editComments: supported,
                lineComments: supported,
                rangeComments: supported,
                read: supported,
                replies: supported,
                resolveThreads: supported,
                verdictApprove: supported,
                verdictComment: supported,
                verdictRequestChanges: supported,
                viewedMarks: supported,
            },
            reviewers: { remove: supported, request: supported },
        },
        reportedAt: ago(HOUR),
        version: 1,
    },
    connectorSlug: "github",
    label: "GitHub",
    limits: { commits: 250, files: 300, reviewers: 15 },
    requestNoun: "pull request",
} as const;

/** The same host without viewed marks of its own: Neore keeps them. */
export const MARKS_KEPT_IN_NEORE = {
    connected: true,
    host: {
        ...HOST,
        capabilities: {
            ...HOST.capabilities,
            groups: {
                ...HOST.capabilities.groups,
                review: { ...HOST.capabilities.groups.review, viewedMarks: { degradation: "synthetic", note: "Kept in Neore.", supported: true } },
            },
        },
    },
};

/** The answer of an account with the connector's host and one server of its own. */
export const SEVERAL_HOSTS = {
    connected: true,
    host: HOST,
    hosts: [
        { address: null, connected: true, host: HOST },
        { address: "git.example.com", connected: true, host: { ...HOST, connectorSlug: "", label: "GitLab", requestNoun: "merge request" } },
    ],
};

export const HEAD_SHA = "9f2c1d7e4b6a8c0d1e2f3a4b5c6d7e8f9a0b1c2d";

type Files = Extract<ReturnOf<typeof api.source_control.functions.getPullRequestFiles>, { status: "ok" }>["files"];
type Threads = Extract<ReturnOf<typeof api.source_control.review_functions.getReviewThreads>, { status: "ok" }>["threads"];
type Discussions = Extract<ReturnOf<typeof api.source_control.conversation_functions.getDiscussions>, { status: "ok" }>["discussions"];
type HeldRuns = Extract<ReturnOf<typeof api.source_control.conversation_functions.getRunsAwaitingApproval>, { status: "ok" }>["runs"];
type Checks = Extract<ReturnOf<typeof api.source_control.functions.getPullRequestChecks>, { status: "ok" }>;
type Commits = Extract<ReturnOf<typeof api.source_control.functions.getPullRequestCommits>, { status: "ok" }>["commits"];
type Viewed = Extract<ReturnOf<typeof api.source_control.review_functions.getViewedFiles>, { status: "ok" }>;
type Merge = Extract<ReturnOf<typeof api.source_control.merge_functions.getMergeStatus>, { status: "ok" }>;
type Guide = NonNullable<ReturnOf<typeof api.source_control.guide_functions.getGuide>>;
type Draft = NonNullable<ReturnOf<typeof api.source_control.review_drafts.getReviewDraft>>;

const TITLES_PATCH = [
    '@@ -10,11 +10,21 @@ import { ago } from "./time";',
    ' import { fetchTitle } from "./api";',
    " ",
    " const cache = new Map<string, string>();",
    " ",
    "-export const titleFor = (id: string) => {",
    "-    return fetchTitle(id);",
    "-};",
    "+export const titleFor = (owner: string, id: string) => {",
    "+    const key = `${owner}:${id}`;",
    "+    const hit = cache.get(key);",
    "+",
    "+    if (hit !== undefined) {",
    "+        return hit;",
    "+    }",
    "+",
    "+    const title = fetchTitle(id);",
    "+    cache.set(key, title);",
    "+",
    "+    return title;",
    "+};",
    " ",
    " export const clearTitles = () => {",
    "     cache.clear();",
    " };",
].join("\n");

/** The file at the head: nine lines above the patch, and a hundred and fifty below it. */
export const TITLES_TEXT = [
    "/** Reads the title of a thread once for all its rows. */",
    ...Array.from({ length: 8 }, (_, index) => (index % 2 === 0 ? "" : `import { helper${String(index)} } from "./helpers/${String(index)}";`)),
    ...TITLES_PATCH.split("\n")
        .slice(1)
        .filter((line) => !line.startsWith("-"))
        .map((line) => line.slice(1)),
    ...Array.from({ length: 150 }, (_, index) => (index % 5 === 0 ? "" : `export const row${String(index)} = titleFor("owner", "${String(index)}");`)),
    "",
].join("\n");

/** A file that was mostly moved in by a new condition: two hunks, the second with nothing else. */
const SPACED_PATCH = [
    "@@ -1,8 +1,10 @@",
    " export const rename = (thread: Thread, title: string) => {",
    "-    const clean = title.trim();",
    "-",
    "-    thread.title = clean;",
    "-    save(thread);",
    "+    if (title !== thread.title) {",
    "+        const clean = title.trim();",
    "+",
    "+        thread.title = clean;",
    "+        save(thread, { silent: true });",
    "+    }",
    " };",
    " ",
    "@@ -40,3 +42,3 @@ export const clear = () => {",
    "-  cache.clear();",
    "+    cache.clear();",
    " };",
].join("\n");

/** Files with changes that are only whitespace, in one of them nothing else. */
export const SPACED_FILES: Files = [
    { additions: 7, deletions: 5, patch: SPACED_PATCH, patchState: "full", path: "src/lib/rename-thread.ts", previousPath: null, status: "modified" },
    {
        additions: 1,
        deletions: 1,
        patch: "@@ -3,2 +3,2 @@\n-  color: red;\n+    color: red;\n }",
        patchState: "full",
        path: "src/styles/thread.css",
        previousPath: null,
        status: "modified",
    },
];

const LIST_PATCH = [
    "@@ -3,7 +3,7 @@ export const useThreadList = (owner: string) => {",
    "     const threads = useThreads(owner);",
    " ",
    "     return threads.map((thread) => {",
    "-        return { ...thread, title: titleFor(thread.id) };",
    "+        return { ...thread, title: titleFor(owner, thread.id) };",
    "     });",
    " };",
].join("\n");

export const FILES: Files = [
    { additions: 12, deletions: 3, patch: TITLES_PATCH, patchState: "full", path: "src/lib/thread-titles.ts", previousPath: null, status: "modified" },
    { additions: 1, deletions: 1, patch: LIST_PATCH, patchState: "full", path: "src/hooks/use-thread-list.ts", previousPath: null, status: "modified" },
    {
        additions: 0,
        deletions: 0,
        patch: null,
        patchState: "host_omitted",
        path: "src/components/sidebar/thread-row.tsx",
        previousPath: "src/components/sidebar/thread-item.tsx",
        status: "renamed",
    },
    {
        additions: 74,
        deletions: 0,
        patch: ["@@ -0,0 +1,3 @@", '+import { expect, it } from "vitest";', "+", '+it("shares a title between rows of one owner", () => {});'].join("\n"),
        patchState: "full",
        path: "src/lib/thread-titles.test.ts",
        previousPath: null,
        status: "added",
    },
    { additions: 0, deletions: 0, patch: null, patchState: "host_omitted", path: "public/sidebar-empty.png", previousPath: null, status: "added" },
];

export const THREADS: Threads = [
    {
        canResolve: true,
        canUnresolve: true,
        comments: [
            {
                authorLogin: "grace",
                body: "Does this need an eviction? A long session keeps every title it ever read.",
                createdAt: ago(5 * HOUR),
                id: "comment_1",
                url: "https://github.com/acme/storefront/pull/482#discussion_r1",
            },
            {
                authorLogin: "ada",
                body: "Good catch. The map is cleared on sign-out, but I will cap it at 500 entries too.",
                createdAt: ago(4 * HOUR),
                id: "comment_2",
            },
        ],
        id: "thread_1",
        isOutdated: false,
        isResolved: false,
        line: 22,
        path: "src/lib/thread-titles.ts",
        side: "new",
        startLine: null,
    },
    {
        canResolve: true,
        canUnresolve: true,
        comments: [{ authorLogin: "linus", body: "Nit: name this `ownerId`, the rest of the file does.", createdAt: ago(DAY), id: "comment_3" }],
        id: "thread_2",
        isOutdated: true,
        isResolved: true,
        line: 14,
        path: "src/lib/thread-titles.ts",
        side: "new",
        startLine: null,
    },
];

export const DRAFT: Draft = {
    body: "",
    comments: [
        {
            body: "Add a test where two owners share a thread id.",
            createdAt: ago(10 * MINUTE),
            id: "draft_1",
            line: 25,
            path: "src/lib/thread-titles.ts",
            side: "new",
            startLine: null,
        },
    ],
    commitId: HEAD_SHA,
    id: "draft_row_1",
    revision: 3,
    submitting: false,
    updatedAt: ago(10 * MINUTE),
    verdict: null,
};

export const CHECKS: Checks = {
    checks: [
        { id: "check_1", name: "lint", required: true, state: "success", url: "https://github.com/acme/storefront/actions/runs/1" },
        { id: "check_2", name: "unit tests (ubuntu)", required: true, state: "failure", url: "https://github.com/acme/storefront/actions/runs/2" },
        { id: "check_3", name: "unit tests (windows)", required: true, state: "pending", url: null },
        { id: "check_4", name: "e2e smoke", required: false, state: "failure", url: "https://github.com/acme/storefront/actions/runs/4" },
        { id: "check_5", name: "bundle size", required: false, state: "success", url: null },
        { id: null, name: "deploy preview", required: false, state: "skipped", url: null },
    ],
    rollup: { complete: true, failing: 1, optionalFailing: 1, pending: 1, state: "failing", waiting: [] },
    status: "ok",
    total: 6,
};

export const CHECKS_EMPTY: Checks = {
    checks: [],
    rollup: { complete: true, failing: 0, optionalFailing: 0, pending: 0, state: "none", waiting: [] },
    status: "ok",
    total: 0,
};

export const COMMITS: Commits = [
    {
        authorName: "Ada Lovelace",
        committedAt: ago(DAY),
        message: "Read thread titles once per owner\n\nThe sidebar asked for each title on its own.",
        sha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
    },
    {
        authorName: "Ada Lovelace",
        committedAt: ago(20 * HOUR),
        message: "Drop the duplicate query in the header",
        sha: "2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c",
    },
    { authorName: "Ada Lovelace", committedAt: ago(2 * HOUR), message: "Cap the title cache at 500 entries", sha: HEAD_SHA },
];

const VIEWED: Viewed = { endCursor: null, files: [{ path: "src/hooks/use-thread-list.ts", state: "viewed" }], hasMore: false, status: "ok" };

export const MERGE_CLEAN: Merge = {
    autoMergeAllowed: true,
    autoMergeEnabled: false,
    branchDeletion: "offered",
    methods: ["squash", "merge", "rebase"],
    stack: null,
    state: "clean",
    status: "ok",
};

export const MERGE_BLOCKED: Merge = {
    autoMergeAllowed: true,
    autoMergeEnabled: true,
    branchDeletion: "offered",
    methods: ["squash"],
    stack: null,
    state: "blocked",
    status: "ok",
};

/** #482 on top of a stack of three: merging it lands #480 and #481 too; #479 at the bottom has merged already. */
export const MERGE_STACKED: Merge = {
    ...MERGE_CLEAN,
    stack: {
        baseBranch: "main",
        baseSha: "5a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
        members: [
            { draft: false, headSha: "1".repeat(40), number: 479, state: "merged", title: "Move the thread list query into a hook" },
            { draft: false, headSha: "2".repeat(40), number: 480, state: "open", title: "Cache thread titles by id" },
            { draft: false, headSha: "3".repeat(40), number: 481, state: "open", title: "Read titles from the cache in the header" },
            { draft: false, headSha: HEAD_SHA, number: 482, state: "open", title: "Cap the title cache at 500 entries" },
        ],
        number: 12,
    },
};

export const GUIDE: Guide = {
    freshness: "current",
    guide: {
        generatedAt: ago(HOUR),
        headSha: HEAD_SHA,
        id: "guide_1",
        instructions: "Look hard at the cache keys.",
        leftOut: 0,
        proposals: [
            {
                body: "A title for a signed-out owner would be cached under `undefined:`. Guard the key.",
                id: "proposal_1",
                kind: "comment",
                line: 15,
                path: "src/lib/thread-titles.ts",
                side: "new",
                startLine: null,
                status: "proposed",
            },
            { id: "proposal_2", kind: "label", name: "performance", reason: "The change removes a per-row read.", status: "proposed" },
        ],
        readStops: [],
        source: "cloud",
        status: "ready",
        stops: [
            {
                explanation: "The cache and its key: one title is read once per owner and id.",
                files: [{ path: "src/lib/thread-titles.ts", ranges: [{ end: 26, side: "new", start: 14 }] }],
                id: "stop_1",
                kind: "core",
                title: "Per-owner title cache",
            },
            {
                explanation: "The only caller passes the owner now.",
                files: [{ path: "src/hooks/use-thread-list.ts", ranges: [{ end: 6, side: "new", start: 6 }] }],
                id: "stop_2",
                kind: "dependent",
                title: "Callers",
            },
            {
                explanation: "",
                files: [{ path: "src/components/sidebar/thread-row.tsx", ranges: [] }],
                id: "stop_3",
                kind: "mechanical",
                title: "",
            },
        ],
        summary: "Thread titles are cached per owner, so the sidebar reads each title once instead of once per row.",
    },
};

/** The first step is read. */
export const GUIDE_ONE_READ: Guide = { ...GUIDE, guide: { ...GUIDE.guide, readStops: ["stop_1"] } };

/** Only the first stop places a file: the other changed files are left to the last step. */
export const GUIDE_NOT_PLACED: Guide = { ...GUIDE, guide: { ...GUIDE.guide, stops: GUIDE.guide.stops.slice(0, 1) } };

const MANY_PATCH = ["@@ -1,2 +1,3 @@", " const a = 1;", "-const b = 2;", "+const b = 3;", "+const c = 4;"].join("\n");

/** The most files a host lists for one change. */
export const MANY_FILES: Files = Array.from({ length: 300 }, (_, index) => {
    return {
        additions: 2,
        deletions: 1,
        patch: MANY_PATCH,
        patchState: "full" as const,
        path: `src/parts/part-${String(index)}.ts`,
        previousPath: null,
        status: "modified",
    };
});

/** Thirty steps of ten files each. */
export const GUIDE_MANY: Guide = {
    ...GUIDE,
    guide: {
        ...GUIDE.guide,
        proposals: [],
        stops: Array.from({ length: 30 }, (_, step) => {
            return {
                explanation: `Files ${String(step * 10)} to ${String(step * 10 + 9)}.`,
                files: MANY_FILES.slice(step * 10, step * 10 + 10).map(({ path }) => ({ path, ranges: [] })),
                id: `many_${String(step)}`,
                kind: "core" as const,
                title: `Part ${String(step + 1)}`,
            };
        }),
    },
};

const discussion = (id: string, authorLogin: string, body: string, age: number, canEdit = false): Discussions[number] => {
    return {
        canReply: false,
        canResolve: false,
        canUnresolve: false,
        comments: [{ authorLogin, body, ...(canEdit && { canEdit }), createdAt: ago(age), id }],
        id,
        isResolvable: false,
        isResolved: false,
    };
};

/** The comments on the pull request as a whole: one of them the reader's own. */
const DISCUSSIONS: Discussions = [
    discussion("issue-1", "mira-hoffmann", "Does this also cover archived threads? They keep their titles in the search results.", 5 * HOUR),
    discussion("issue-2", "daniel-okafor", "Yes, they go through the same cache.", 3 * HOUR, true),
];

/** The same on a host whose comments can be answered and settled: one is still open. */
export const DISCUSSIONS_TO_SETTLE: Discussions = [
    { ...discussion("d1", "mira-hoffmann", "Does this also cover archived threads?", 5 * HOUR), canReply: true, canResolve: true, isResolvable: true },
    { ...discussion("d2", "grace", "Name the cache after what it holds.", 6 * HOUR), canReply: true, canUnresolve: true, isResolvable: true, isResolved: true },
];

export interface DevelopReviewOptions {
    checks?: Checks;
    commits?: Commits;
    discussions?: Discussions;
    draft?: Draft | null;
    files?: Files;
    guide?: Guide | null;
    heldRuns?: HeldRuns;
    merge?: Merge;
    pull?: ReturnOf<typeof api.source_control.functions.getPullRequest>;
    standing?: Extract<ReturnOf<typeof api.source_control.review_functions.getReviewStanding>, { status: "ok" }>;
    systemNotes?: number;
    /** The pull request has a newer head than the page when a file is asked for. */
    fileText?: "moved";
    threads?: Threads;
}

/**
 * Everything the selected pull request's tabs read, on a host that offers the whole review: the Develop page's own
 * fixtures first, then the files, review threads, checks, commits, merge status and guide on top of them.
 */
export const developReviewFixtures = (options: DevelopReviewOptions = {}): LunoraFixture[] => {
    return [
        ...developFixtures(),
        lunora(api.source_control.functions.getDevelopHost, { connected: true, host: HOST } as never),
        ...(options.pull === undefined ? [] : [lunora(api.source_control.functions.getPullRequest, options.pull)]),
        lunora(api.source_control.functions.getPullRequestFiles, {
            // The comparison the host read the page at: the pull request's own head and base, so line actions are offered.
            comparison: { baseBranch: "main", baseSha: "5a1b2c3d4e5f60718293a4b5c6d7e8f901234567", headSha: HEAD_SHA },
            files: options.files ?? FILES,
            hasMore: false,
            page: 1,
            status: "ok",
        }),
        lunora(api.source_control.functions.getPullRequestFileText, {
            readAs: sessionFor(getActivePersona())?.user.id ?? "",
            ...(options.fileText === "moved" ? { reason: "moved", status: "refused" } : { status: "ok", text: TITLES_TEXT }),
        }),
        lunora(api.source_control.functions.getPullRequestCommits, { commits: options.commits ?? COMMITS, hasMore: false, page: 1, status: "ok" }),
        lunora(api.source_control.functions.getPullRequestChecks, options.checks ?? CHECKS),
        lunora(api.source_control.conversation_functions.getDiscussions, {
            discussions: options.discussions ?? DISCUSSIONS,
            endCursor: null,
            hasMore: false,
            status: "ok",
            ...(options.systemNotes !== undefined && { systemNotes: options.systemNotes }),
        }),
        lunora(api.source_control.conversation_functions.getMediaTicket, { expiresAt: ago(-HOUR), ticket: "ticket" }),
        lunora(api.source_control.conversation_functions.getRunsAwaitingApproval, { runs: options.heldRuns ?? [], status: "ok" }),
        lunora(api.source_control.review_functions.getReviewThreads, { endCursor: null, hasMore: false, status: "ok", threads: options.threads ?? THREADS }),
        ...(options.standing === undefined ? [] : [lunora(api.source_control.review_functions.getReviewStanding, options.standing)]),
        lunora(api.source_control.review_functions.getViewedFiles, VIEWED),
        lunora(api.source_control.review_drafts.getReviewDraft, options.draft === undefined ? null : options.draft),
        lunora(api.source_control.merge_functions.getMergeStatus, options.merge ?? MERGE_CLEAN),
        // Neore has found nothing yet; the findings stories answer with a store.
        lunora(api.source_control.findings_functions.getFindings, null),
        lunora(api.source_control.guide_functions.getGuide, options.guide === undefined ? GUIDE : options.guide),
        lunora(api.source_control.issue_functions.getIssueFilterOptions, () => ({
            labels: [
                { color: "d73a4a", name: "bug" },
                { color: "0e8a16", name: "performance" },
                { color: null, name: "sidebar" },
            ],
            people: ["ada", "grace", "linus@acme.test"],
            readAs: sessionFor(getActivePersona())?.user.id ?? "",
            status: "ok" as const,
        })),
        lunora(api.devices.functions.listDevices, []),
        lunora(api.source_control.freshness.listWatchedRepositories, { limit: 20, watched: [] }),
        lunora(api.source_control.freshness.refreshWatchedRepositories, { polled: 0, status: "ok" }),
    ];
};

/** A change from a fork whose author lets the maintainers push to it. */
export const FORKED_PULL: NonNullable<DevelopReviewOptions["pull"]> = {
    detail: {
        additions: 12,
        authorLogin: "linus",
        baseBranch: "main",
        baseSha: "5a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
        body: "Fixes the title of an archived thread.",
        bodyTruncated: false,
        changedFiles: 5,
        commitCount: 1,
        createdAt: ago(DAY),
        deletions: 3,
        draft: false,
        headBranch: "archived-titles",
        headInBaseRepository: false,
        headSha: HEAD_SHA,
        labels: ["bug", "sidebar"],
        maintainerEdits: true,
        mergeState: "clean",
        number: 482,
        repository: "acme/storefront",
        // Some hosts (Azure DevOps) name a person by their email address.
        reviewers: ["ada", "grace", "linus@acme.test"],
        state: "open",
        title: "Keep the title of an archived thread",
        updatedAt: ago(HOUR),
        url: "https://github.com/acme/storefront/pull/482",
    },
    leftOut: { commits: 0, files: 0 },
    status: "ok",
};

const PAGE = "https://github.com/acme/storefront";
const UPLOADS = "https://github.com/user-attachments/assets/";
const BEFORE = `${UPLOADS}0f1d5a16-8556-4bd3-8d5b-079f77f86d33`;

/** A change whose texts use what a host's Markdown has: references, a list, code, an upload and a picture from elsewhere. */
export const RICH_PULL: NonNullable<DevelopReviewOptions["pull"]> = {
    ...FORKED_PULL,
    detail: {
        ...(FORKED_PULL as Extract<typeof FORKED_PULL, { status: "ok" }>).detail,
        body: `Fixes #480, found by @grace in 1a2b3c4d5e6f.\n\n- keeps the **title** of an archived thread\n- \`titleFor("#12")\` stays code\n\n![Before](${BEFORE})\n\n![a badge](https://badges.example.com/build.svg)`,
    },
    text: {
        lineBreaks: true,
        references: {
            commit: `${PAGE}/commit/{id}`,
            numbers: [{ prefix: "#", url: `${PAGE}/issues/{id}` }],
            person: "https://github.com/{id}",
        },
        uploads: { prefixes: [UPLOADS], root: null },
    },
};

const byBot = (id: string, body: string, age: number): Discussions[number] => {
    const { comments, ...rest } = discussion(id, "renovate[bot]", body, age);

    return { ...rest, comments: comments.map((comment) => ({ ...comment, isBot: true as const })) };
};

/** People and two bots, on a host that also counts the notes it wrote itself. */
export const DISCUSSIONS_WITH_BOTS: Discussions = [
    byBot("b1", "Coverage went from **81%** to 84%.", 6 * HOUR),
    discussion("p1", "mira-hoffmann", "Same as #479, but for archived threads. cc @linus", 5 * HOUR),
    byBot("b2", "The preview is ready.", 4 * HOUR),
];

/** The backend's answer for an upload: a grey picture. */
export const mediaHandler = () =>
    http.get(
        `${env.VITE_LUNORA_URL}/source-control/media/:ticket`,
        () =>
            new HttpResponse(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160"><rect width="480" height="160" fill="#b9c0c7"/></svg>`, {
                headers: { "Content-Type": "image/svg+xml" },
            }),
    );

type PullAnswer = Extract<NonNullable<DevelopReviewOptions["pull"]>, { status: "ok" }>;

/** The selected pull request with its detail changed: the author, the asked reviewers, a draft, a long title. */
export const pullWith = (detail: Partial<PullAnswer["detail"]>): NonNullable<DevelopReviewOptions["pull"]> => {
    const base = FORKED_PULL as PullAnswer;

    return { ...base, detail: { ...base.detail, maintainerEdits: undefined, ...detail } } as PullAnswer;
};

/** What the reviews stand at for a reader who is, or is not, the author. */
export const standingOf = (
    viewer: { login: string; verdict: "approved" | "changes_requested" | "earlier_approval" | "earlier_changes_requested" | "none" | "unknown" } | null,
    more: Partial<NonNullable<DevelopReviewOptions["standing"]>> = {},
): NonNullable<DevelopReviewOptions["standing"]> => {
    return { approvals: 0, changesRequested: 0, complete: true, earlierApprovals: 0, status: "ok", undatedApprovals: 0, viewer, ...more };
};

/** Every check passes. */
export const CHECKS_PASSING: Checks = {
    checks: [{ id: "check_1", name: "lint", required: true, state: "success", url: null }],
    rollup: { complete: true, failing: 0, optionalFailing: 0, pending: 0, state: "passing", waiting: [] },
    status: "ok",
    total: 1,
};

export const LONG_GERMAN_TITLE =
    "Titel von Unterhaltungen pro Besitzer zwischenspeichern, damit die Seitenleiste nicht mehr für jede Zeile neu nachfragt und die Rechtschreibprüfung";

/** The host the review stories use, for a fixture that adds a capability to it. */
export const REVIEW_HOST = HOST;
