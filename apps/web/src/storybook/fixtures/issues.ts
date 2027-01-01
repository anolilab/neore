import type { ArgsOf, ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { IssueComment, IssueSummary } from "@neore/backend/source-control/issue-types";

import { ago, DAY, HOUR } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora } from "../lunora";
import { getActivePersona, sessionFor } from "../session";
import { HOST } from "./workspace";

type Procedures = typeof api.source_control.issue_functions;
type Issues = ReturnOf<Procedures["listIssues"]>;

export const ISSUE_REPOSITORY = "acme/storefront";

const BUG = { color: "d73a4a", name: "bug" };
const FEATURE = { color: "a2eeef", name: "enhancement" };
const FIRST = { color: "0e8a16", name: "good first issue" };
const REVIEW = { color: "5319e7", name: "needs a very careful review from the platform team" };

const issue = (number: number, title: string, over: Partial<IssueSummary> = {}): IssueSummary => {
    return {
        assignees: [],
        authorLogin: "grace",
        closedAs: null,
        commentCount: number % 5,
        createdAt: ago(9 * DAY),
        labels: [],
        number,
        openPullRequests: 0,
        state: "open",
        title,
        updatedAt: ago((520 - number) * HOUR),
        url: `https://github.com/${ISSUE_REPOSITORY}/issues/${String(number)}`,
        ...over,
    };
};

export const ISSUES: IssueSummary[] = [
    issue(518, "Checkout button stays disabled after a declined card", { assignees: ["ada", "linus@acme.test"], labels: [BUG], openPullRequests: 1 }),
    issue(515, "Let shoppers save a cart and come back to it on another device", { authorLogin: "linus", labels: [FEATURE, FIRST] }),
    issue(511, "Prices flicker between currencies on the first load when the region cookie is missing and the visitor arrives from a shared link", {
        labels: [BUG, FEATURE, FIRST, REVIEW],
    }),
    issue(507, "購入履歴の日付がずれる 🗓️", { authorLogin: "renovate[bot]" }),
    issue(498, "Document the webhook retry schedule", { closedAs: "completed", state: "closed" }),
    issue(490, "Support carrier pigeons as a shipping method", { closedAs: "not_planned", state: "closed" }),
    ...Array.from({ length: 18 }, (_, index) => issue(480 - index, `Follow-up ${String(index + 1)} from the accessibility audit`)),
];

const COMMENTS: IssueComment[] = [
    {
        authorLogin: "linus",
        body: "I can reproduce this with any card that answers `card_declined`.\n\n1. Pay with 4000 0000 0000 0002\n2. Change the card\n3. The button never comes back",
        bodyTruncated: false,
        createdAt: ago(2 * DAY),
        hidden: false,
        id: "c1",
    },
    { authorLogin: "ghost", body: "", bodyTruncated: false, createdAt: ago(DAY), hidden: true, id: "c2" },
];

const readAs = (): string => sessionFor(getActivePersona())?.user.id ?? "";

export interface IssueFixtureOptions {
    /** The chats already linked to the opened issue. */
    chats?: ReturnOf<typeof api.source_control.issue_work.listChatsForIssue>;
    /** What the opened issue and its first comment say, instead of the usual text. */
    bodies?: { comment: string; issue: string };
    connected?: boolean;
    /** The first page of the list, whatever is asked for; unset, the list is filtered as the host would. */
    list?: Partial<Issues> | ((args: ArgsOf<Procedures["listIssues"]>) => Partial<Issues>);
    repositories?: string[];
}

export const issueFixtures = ({
    bodies,
    chats = [],
    connected = true,
    list,
    repositories = [ISSUE_REPOSITORY, "acme/billing", "acme/docs"],
}: IssueFixtureOptions = {}): LunoraFixture[] => [
    lunora(api.source_control.functions.getDevelopHost, { connected, host: HOST } as never),
    lunora(api.source_control.issue_functions.listIssues, (args): ReturnOf<Procedures["listIssues"]> => {
        if (list !== undefined) {
            return { readAs: readAs(), ...(typeof list === "function" ? list(args) : list) } as Issues;
        }

        const items = ISSUES.filter(
            (entry) =>
                (args.state === "all" || entry.state === args.state) &&
                entry.title.toLowerCase().includes((args.text ?? "").toLowerCase()) &&
                (args.author === undefined || entry.authorLogin === args.author) &&
                (args.labels ?? []).every((label) => entry.labels.some((own) => own.name === label)),
        );

        return {
            endCursor: null,
            hasMore: false,
            issuesEnabled: true,
            items,
            readAs: readAs(),
            repository: args.repository,
            status: "ok",
            total: items.length,
            truncated: false,
        };
    }),
    lunora(api.source_control.issue_functions.getIssue, (args): ReturnOf<Procedures["getIssue"]> => {
        const found = ISSUES.find((entry) => entry.number === args.number);

        if (!found) {
            return { readAs: readAs(), status: "not_found" };
        }

        return {
            comments: {
                endCursor: "more",
                hasMore: true,
                items: COMMENTS.map((comment, index) => (bodies && index === 0 ? { ...comment, body: bodies.comment } : comment)),
            },
            detail: {
                ...found,
                body:
                    bodies?.issue ??
                    "After a declined card the **Pay** button stays disabled, even once a valid card is entered.\n\nExpected: the button works again as soon as the card changes.\n\n```\nPOST /api/checkout 402\n```\n\n<!-- Leave this line for the triage bot. -->\n\n![Screenshot](https://tracker.example/shot.png)",
                bodyTruncated: false,
                commentCount: 3,
                milestone: "December release",
                pullRequests: [
                    { number: 482, repository: ISSUE_REPOSITORY, state: "open", title: "Enable the button again when the card changes" },
                    { number: 470, repository: ISSUE_REPOSITORY, state: "closed", title: "Reset checkout on every error" },
                ],
                repository: ISSUE_REPOSITORY,
            },
            readAs: readAs(),
            status: "ok",
        };
    }),
    lunora(api.source_control.issue_work.listChatsForIssue, chats),
    lunora(api.devices.functions.listDevices, []),
    lunora(api.source_control.issue_functions.getIssueComments, (): ReturnOf<Procedures["getIssueComments"]> => {
        return {
            comments: { endCursor: null, hasMore: false, items: [{ ...(COMMENTS[0] as IssueComment), body: "Fixed on my branch.", id: "c3" }] },
            readAs: readAs(),
            status: "ok",
        };
    }),
    lunora(api.source_control.issue_functions.getIssueFilterOptions, (): ReturnOf<Procedures["getIssueFilterOptions"]> => {
        return { labels: [BUG, FEATURE, FIRST, REVIEW], people: ["ada", "grace", "linus@acme.test"], readAs: readAs(), status: "ok" };
    }),
    lunora(api.source_control.issue_functions.listIssueRepositories, (): ReturnOf<Procedures["listIssueRepositories"]> => {
        return { readAs: readAs(), repositories, status: "ok" };
    }),
];
