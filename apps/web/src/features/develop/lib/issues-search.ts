import { cutText } from "@neore/ai/utils/cut-text";
import type { IssueStateFilter } from "@neore/backend/source-control/issue-types";
import {
    isIssuePerson,
    ISSUE_LABEL_MAX_CHARS,
    ISSUE_LABELS_MAX,
    ISSUE_NOBODY,
    ISSUE_NUMBER_MAX,
    ISSUE_STATES,
    ISSUE_TEXT_MAX_CHARS,
} from "@neore/backend/source-control/issue-types";

import { repoOf, serverOf } from "./search";

/** What the address of the Issues page holds: the repository, the filters over it, and which issue is open. */
export interface IssuesSearch {
    assignee?: string;
    author?: string;
    /** The connected server whose repositories are offered; left out for the connector's host. A repository names its own. */
    host?: string;
    labels?: string[];
    number?: number;
    /** Words to look for. */
    q?: string;
    repository?: string;
    /** Left out for the default, open. */
    state?: Exclude<IssueStateFilter, "open">;
}

const personOf = (value: unknown, special?: string): string | undefined =>
    typeof value === "string" && (value === special || isIssuePerson(value)) ? value : undefined;

const labelsOf = (value: unknown): string[] => {
    const listed: unknown[] = Array.isArray(value) ? value : [value];
    const labels = listed.filter((name): name is string => typeof name === "string" && name.trim() !== "" && name.length <= ISSUE_LABEL_MAX_CHARS);

    return [...new Set(labels)].slice(0, ISSUE_LABELS_MAX);
};

/** Reads the address leniently: a part that does not fit is dropped, never an error. Filters mean nothing without a repository. */
export const validateIssuesSearch = (search: { [Key in keyof IssuesSearch]?: unknown }): IssuesSearch => {
    const repo = repoOf(search.repository);
    const host = serverOf(search.host);

    if (repo === undefined) {
        return host === undefined ? {} : { host };
    }

    const assignee = personOf(search.assignee, ISSUE_NOBODY);
    const author = personOf(search.author);
    const labels = labelsOf(search.labels);
    const number = Number(search.number);
    // A search for a number arrives as one: the router reads `q=123` from the address as JSON.
    const text = typeof search.q === "string" || typeof search.q === "number" ? cutText(String(search.q).trim(), ISSUE_TEXT_MAX_CHARS) : "";
    const state = ISSUE_STATES.find((candidate) => candidate === search.state);

    return {
        ...(assignee !== undefined && { assignee }),
        ...(author !== undefined && { author }),
        ...(host !== undefined && { host }),
        ...(labels.length > 0 && { labels }),
        ...(Number.isSafeInteger(number) && number > 0 && number <= ISSUE_NUMBER_MAX && { number }),
        ...(text !== "" && { q: text }),
        repository: repo,
        ...(state !== undefined && state !== "open" && { state }),
    };
};

/** How many filters narrow the list: what "clear" would remove. The state is a view of its own, not one of them. */
export const activeFilters = (search: IssuesSearch): number =>
    [search.assignee, search.author, search.q].filter((value) => value !== undefined).length + (search.labels?.length ?? 0);

/** The address without its narrowing filters: the repository, the state and the open issue stay. */
export const withoutFilters = ({ host, number, repository: repo, state }: IssuesSearch): IssuesSearch => {
    return { ...(host !== undefined && { host }), number, repository: repo, state };
};
