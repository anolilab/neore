import { useLingui } from "@lingui/react/macro";
import type { DiffLineKind } from "@neore/client-runtime";

/** What makes the first line of a change a place the review keys can go to, out of the tab order. Nothing for any other line. */
export const useHunkRow = ({ kind, text }: { kind: DiffLineKind; text: string }) => {
    const { t } = useLingui();

    return kind === "hunk" ? { "aria-label": t`Change: ${text}`, "data-review-hunk": "", role: "group", tabIndex: -1 } : undefined;
};
