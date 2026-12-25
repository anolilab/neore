import { defineModule } from "lunorash/server";

export default defineModule({
    description:
        "Develop mode: pull requests across Git hosts, read and reviewed through one host adapter. Owns the review drafts, the AI guides, the threads a pull request is worked on in, the issues a thread is about, the Git servers a person connected with an access token, the files they marked viewed where the host keeps no such marks, and the watched repositories (their cached review-request lists, poll schedule and webhook secrets).",
    tables: [
        "pullRequestGuides",
        "pullRequestStateScans",
        "pullRequestThreads",
        "reviewDrafts",
        "sourceControlConnections",
        "threadIssueLinks",
        "viewedFileMarks",
        "watchedRepositories",
    ],
});
