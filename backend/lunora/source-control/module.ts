import { defineModule } from "lunorash/server";

export default defineModule({
    description:
        "Develop mode: pull requests across Git hosts, read and reviewed through one host adapter. Owns the review drafts, the AI guides, the threads a pull request is worked on in, the issues a thread is about, the Git servers a person connected with an access token, the files they marked viewed where the host keeps no such marks, the findings of their review guides and the pull requests they put back in the queue, and the watched repositories (their cached review-request lists, poll schedule and webhook secrets).",
    tables: [
        "pullRequestFindings",
        "pullRequestGuides",
        "pullRequestStateScans",
        "pullRequestThreads",
        "reviewDrafts",
        "reviewQueueSkips",
        "sourceControlConnections",
        "threadIssueLinks",
        "viewedFileMarks",
        "watchedRepositories",
    ],
});
