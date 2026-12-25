import type { ViewedState } from "@neore/backend/source-control/types";

export const countViewed = (paths: ReadonlyArray<string>, states: ReadonlyMap<string, ViewedState>): number =>
    paths.filter((path) => states.get(path) === "viewed").length;

interface ViewedPage {
    files?: ReadonlyArray<{ path: string; state: ViewedState }>;
    status: string;
}

/** The viewed state of every file the pages that loaded name, by path. A page that failed names none. */
export const viewedStatesOf = (pages: ReadonlyArray<ViewedPage>): Map<string, ViewedState> =>
    new Map(pages.flatMap((page) => (page.status === "ok" ? (page.files ?? []).map((file) => [file.path, file.state] as const) : [])));
