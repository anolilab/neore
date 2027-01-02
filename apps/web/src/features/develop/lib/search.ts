import { REPOSITORY_ADDRESS_MAX_CHARS } from "@neore/backend/source-control/repo-address";
import type { InboxSection } from "@neore/backend/source-control/types";
import { INBOX_SECTIONS } from "@neore/backend/source-control/types";

export const DEVELOP_TABS = ["description", "guide", "findings", "files", "checks", "commits"] as const;

export type DevelopTab = (typeof DEVELOP_TABS)[number];

/** What the address of the page holds: which section of the inbox, and which pull request is open. */
export interface DevelopSearch {
    /** The connected server the inbox is of; left out for the connector's host. A repository names its own. */
    host?: string;
    number?: number;
    repository?: string;
    section?: InboxSection;
    tab?: DevelopTab;
}

/** `owner/name`, or a path on a server with the server (and its port) in front. A name with a space is percent-encoded. */
const REPOSITORY = /^[\w.-]{1,255}(?::\d{1,5})?(?:\/[\w.%~-]{1,255}){1,21}$/u;
/** A server's own address: its host, and the folder it is mounted under. */
const SERVER = /^[\w-]+(?:\.[\w-]+)+(?::\d{1,5})?(?:\/[\w.~-]+)*$/u;
const isDotSegment = (segment: string): boolean => segment === "." || segment === "..";

const pick = <T extends string>(allowed: ReadonlyArray<T>, value: unknown): T | undefined => allowed.find((candidate) => candidate === value);

/** A repository named in an address, or `undefined` when it does not have the shape of one. */
export const repoOf = (value: unknown): string | undefined =>
    typeof value === "string" &&
    value.length <= REPOSITORY_ADDRESS_MAX_CHARS &&
    REPOSITORY.test(value) &&
    value.split("/").every((segment) => !isDotSegment(segment))
        ? value
        : undefined;

/** A server named in an address, or `undefined` when it does not have the shape of one. */
export const serverOf = (value: unknown): string | undefined =>
    typeof value === "string" && value.length <= REPOSITORY_ADDRESS_MAX_CHARS && SERVER.test(value) ? value : undefined;

/** Reads the address leniently: a part that does not fit is dropped, never an error. */
export const validateDevelopSearch = (search: { host?: unknown; number?: unknown; repository?: unknown; section?: unknown; tab?: unknown }): DevelopSearch => {
    const repo = repoOf(search.repository);
    const number = Number(search.number);
    const hasRequest = repo !== undefined && Number.isSafeInteger(number) && number > 0;

    const host = serverOf(search.host);

    return {
        ...(host !== undefined && { host }),
        ...(hasRequest && { number, repository: repo }),
        ...(pick(INBOX_SECTIONS, search.section) !== undefined && { section: pick(INBOX_SECTIONS, search.section) }),
        ...(hasRequest && pick(DEVELOP_TABS, search.tab) !== undefined && { tab: pick(DEVELOP_TABS, search.tab) }),
    };
};
