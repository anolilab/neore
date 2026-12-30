import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { Icon } from "@phosphor-icons/react";
import { BooksIcon, ChatCircleIcon, GitPullRequestIcon, HouseIcon, ListChecksIcon } from "@phosphor-icons/react";

/** One page of the app. */
export interface NavPage {
    /** PostHog feature flag that must be enabled to show this page. */
    featureFlag?: string;
    /** Its tab, when the place has more than one page. */
    label: MessageDescriptor;
    /** Hide this page for anonymous / guest users. */
    requiresAuth?: boolean;
    /** The page's address; every address under it belongs to the page too. */
    to: string;
}

/** One place on the rail and in the phone's menu: a page, or a few that belong together and share a row of tabs. */
export interface NavPlace {
    icon: Icon;
    id: "chat" | "develop" | "home" | "library" | "tasks";
    /** The link's visible text, its one accessible name and its tooltip. */
    label: MessageDescriptor;
    pages: ReadonlyArray<NavPage>;
}

/** The places in order. Add, remove or reorder pages here only. */
export const NAV_PLACES: ReadonlyArray<NavPlace> = [
    { icon: HouseIcon, id: "home", label: msg`Home`, pages: [{ label: msg`Home`, requiresAuth: true, to: "/dashboard" }] },
    { icon: ChatCircleIcon, id: "chat", label: msg`Chat`, pages: [{ label: msg`Chat`, to: "/chat" }] },
    { icon: ListChecksIcon, id: "tasks", label: msg`Tasks`, pages: [{ label: msg`Tasks`, requiresAuth: true, to: "/tasks" }] },
    {
        icon: BooksIcon,
        id: "library",
        label: msg({ comment: "Place that holds the prompts, skills, pages and files a person keeps", message: "Library" }),
        pages: [
            { label: msg`Prompts`, to: "/prompts" },
            { label: msg`Skills`, to: "/skills" },
            { label: msg`Pages`, requiresAuth: true, to: "/pages" },
            { label: msg`Vault`, requiresAuth: true, to: "/vault" },
        ],
    },
    {
        icon: GitPullRequestIcon,
        id: "develop",
        label: msg`Develop`,
        pages: [
            { label: msg`Repositories`, requiresAuth: true, to: "/develop" },
            { label: msg`Evals`, requiresAuth: true, to: "/evals" },
            { featureFlag: "workflow", label: msg`Workflows`, to: "/workflow" },
        ],
    },
];

export const isOnPage = (page: Pick<NavPage, "to">, pathname: string): boolean => pathname === page.to || pathname.startsWith(`${page.to}/`);

/** The places this person may see, each with only the pages they may see. */
export const visiblePlaces = ({ isAnonymous, isFlagEnabled }: { isAnonymous: boolean; isFlagEnabled: (flag: string) => boolean | undefined }): NavPlace[] =>
    NAV_PLACES.map((place) => {
        return {
            ...place,
            pages: place.pages.filter(
                (page) => !(page.requiresAuth && isAnonymous) && (page.featureFlag === undefined || isFlagEnabled(page.featureFlag) === true),
            ),
        };
    }).filter((place) => place.pages.length > 0);
