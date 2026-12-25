import type { ViewedState } from "@neore/backend/source-control/types";

interface ViewedPage {
    files?: ReadonlyArray<{ path: string; state: ViewedState }>;
    status: string;
}

/** The viewed state of every file the pages that loaded name, by path. A page that failed names none. */
export const viewedStatesOf = (pages: ReadonlyArray<ViewedPage>): Map<string, ViewedState> =>
    new Map(pages.flatMap((page) => (page.status === "ok" ? (page.files ?? []).map((file) => [file.path, file.state] as const) : [])));
